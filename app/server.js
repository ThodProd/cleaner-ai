#!/usr/bin/env node
'use strict';

/**
 * CleanerAI server.
 *
 * Serves the web UI, streams scans over SSE, and accepts "delete requests"
 * that are executed by the agent worker (see app/agent-worker.js).
 *
 * Binds to 127.0.0.1 only.
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const net = require('net');
const { execFile, spawn } = require('child_process');

const { scanRoot, expandDir } = require('./lib/scanner');
const { groupItems, classify, flagFor, CATEGORIES } = require('./lib/categorize');
const { listDrives, getDrive } = require('./lib/drives');
const { isAdmin, psQuote } = require('./lib/win');
const queue = require('./lib/agent-queue');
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

let actualPort = PORT;

// Folders that are huge and useless to measure unless explicitly requested.
const SYSTEM_SKIP = new Set([
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
  'recovery',
  'perflogs',
  'config.msi',
  'system volume information',
  '$recycle.bin',
  'boot',
  'efi',
  'documents and settings'
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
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

function plainNode(node, depth = 0) {
  const out = {
    name: node.name,
    path: node.path,
    kind: node.kind,
    size: node.size,
    files: node.files,
    dirs: node.dirs,
    errors: node.errors || 0,
    omitted: node.omitted || 0,
    omittedSize: node.omittedSize || 0,
    skipped: !!node.skipped,
    flag: depth <= 2 ? flagFor(node) : '',
    children: (node.children || []).map((c) => plainNode(c, depth + 1))
  };
  if (depth === 0 && node.meta) out.meta = node.meta;
  return out;
}

function clamp(n, min, max, fallback) {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, Math.round(v)));
}

let activeScan = null;

async function handleScan(req, res, url) {
  if (activeScan) {
    sendText(res, 409, 'Сканирование уже идёт');
    return;
  }

  const driveParam = url.searchParams.get('drive');
  const depth = clamp(url.searchParams.get('depth'), 1, 6, 4);
  const includeSystem = url.searchParams.get('includeSystem') === '1';

  let drive = null;
  let root = null;

  if (DEV_ROOT) {
    root = path.resolve(DEV_ROOT);
    drive = { letter: path.basename(root), root, label: 'TEST', type: 'fixed', total: 0, free: 0, used: 0, percent: 0 };
  } else {
    drive = await getDrive(driveParam);
    if (!drive) {
      sendText(res, 400, 'Диск не найден');
      return;
    }
    root = drive.root;
  }

  try {
    await fsp.access(root);
  } catch {
    sendText(res, 400, 'Нет доступа к диску');
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  if (res.flushHeaders) res.flushHeaders();

  const signal = { cancelled: false };
  activeScan = signal;
  let closed = false;

  const send = (obj) => {
    if (closed) return;
    res.write('data: ' + JSON.stringify(obj) + '\n\n');
  };

  req.on('close', () => {
    closed = true;
    signal.cancelled = true;
  });

  const startedAt = Date.now();
  send({ type: 'start', drive, root, options: { depth, includeSystem } });

  let lastProgress = 0;
  const onProgress = (p) => {
    const now = Date.now();
    if (now - lastProgress < 150 && p.completed !== p.total) return;
    lastProgress = now;
    send({
      type: 'progress',
      total: p.total,
      completed: p.completed || 0,
      current: p.current || ''
    });
  };

  try {
    const items = await scanRoot(root, {
      signal,
      maxDepth: depth,
      skipNames: includeSystem ? null : SYSTEM_SKIP,
      onProgress
    });

    const groups = groupItems(items).map((g) => ({
      id: g.id,
      title: g.title,
      icon: g.icon,
      desc: g.desc,
      size: g.size,
      safeSize: g.safeSize,
      count: g.count,
      items: g.items.map((i) => plainNode(i))
    }));

    const totals = {
      size: items.reduce((s, i) => s + i.size, 0),
      safeSize: items.reduce((s, i) => s + (i.meta && i.meta.safety === 'safe' ? i.size : 0), 0),
      items: items.length,
      files: items.reduce((s, i) => s + (i.files || 0), 0),
      errors: items.reduce((s, i) => s + (i.errors || 0), 0),
      skipped: items.filter((i) => i.skipped).length
    };

    send({
      type: 'done',
      result: {
        drive,
        root,
        startedAt: new Date(startedAt).toISOString(),
        durationMs: Date.now() - startedAt,
        options: { depth, includeSystem },
        totals,
        groups
      }
    });
  } catch (err) {
    if (err.code === 'CANCELLED') {
      send({ type: 'cancelled' });
    } else {
      send({ type: 'error', message: err.message || 'Ошибка сканирования' });
    }
  } finally {
    activeScan = null;
    if (!closed) res.end();
  }
}

function rootForDrive(driveParam) {
  if (DEV_ROOT) return path.resolve(DEV_ROOT);
  if (!driveParam || !/^[A-Za-z]$/.test(String(driveParam))) return null;
  return String(driveParam).toUpperCase() + ':\\';
}

async function handleAgentRequest(req, res) {
  const body = await readBody(req);
  if (body.confirm !== 'DELETE') {
    return sendJson(res, 400, { ok: false, error: 'Нет подтверждения (confirm: DELETE)' });
  }

  const driveRoot = body.driveRoot || rootForDrive(body.drive);
  if (!driveRoot) return sendJson(res, 400, { ok: false, error: 'Не указан диск' });

  const incoming = Array.isArray(body.items) ? body.items : [];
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
      note: String(raw.note || '').slice(0, 800)
    });
  }

  if (!allowed.length) {
    return sendJson(res, 400, { ok: false, error: 'Все пути защищены', blocked });
  }

  const request = await queue.createRequest({
    paths: allowed,
    mode: body.mode === 'permanent' ? 'permanent' : 'recycle',
    driveRoot,
    note: String(body.note || '').slice(0, 2000),
    source: 'web'
  });

  // Make sure an agent is around; if not, start the built-in worker.
  const status = await queue.readStatus();
  let agentStarted = false;
  if (!status.alive) {
    try {
      await startWorker(false);
      agentStarted = true;
    } catch {
      // UI will still show the request as pending.
    }
  }

  sendJson(res, 200, {
    ok: true,
    request: {
      id: request.id,
      status: request.status,
      totalCount: request.totalCount,
      totalSize: request.totalSize,
      hasNotes: request.items.some((i) => i.note) || !!request.note
    },
    blocked,
    agentStarted
  });
}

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

async function elevateServer(res) {
  if (await isAdmin()) return sendJson(res, 200, { ok: true, already: true });

  const port = await findFreePort(actualPort + 1);
  if (!port) return sendJson(res, 500, { ok: false, error: 'Нет свободного порта' });

  const ps =
    `Start-Process -FilePath ${psQuote(process.execPath)} ` +
    `-ArgumentList ${psQuote(`"${SERVER_FILE}" --port ${port} --elevated`)} ` +
    `-WorkingDirectory ${psQuote(APP_ROOT)} -Verb RunAs`;

  await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, () => resolve());
  });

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

async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${HOST}:${actualPort}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    // ---------------- API -------------------------------------------------
    if (pathname === '/api/status') {
      const [drives, admin, agent] = await Promise.all([
        DEV_ROOT ? devDrive().then((d) => [d]) : listDrives(url.searchParams.has('refresh')),
        isAdmin(),
        queue.readStatus()
      ]);
      return sendJson(res, 200, {
        app: 'cleaner-ai',
        version: VERSION,
        platform: process.platform,
        admin,
        elevatedInstance: ELEVATED_FLAG,
        port: actualPort,
        drives,
        agent,
        devMode: !!DEV_ROOT,
        actions: system.listActions()
      });
    }

    if (pathname === '/api/scan') {
      return handleScan(req, res, url);
    }

    if (pathname === '/api/scan/cancel' && req.method === 'POST') {
      if (activeScan) activeScan.cancelled = true;
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/expand' && req.method === 'GET') {
      const p = url.searchParams.get('path');
      const drive = await getDrive(url.searchParams.get('drive'));
      const driveRoot = DEV_ROOT || (drive && drive.root);
      if (!p) return sendJson(res, 400, { ok: false, error: 'Нет пути' });
      const reason = protectionReason(p, { driveRoot, appDir: APP_ROOT });
      if (reason && reason !== 'Защищённый системный путь') {
        return sendJson(res, 400, { ok: false, error: reason });
      }
      const children = await expandDir(p, {});
      return sendJson(res, 200, { ok: true, children: children.map((c) => plainNode(c)) });
    }

    if (pathname === '/api/agent/request' && req.method === 'POST') {
      return handleAgentRequest(req, res);
    }

    if (pathname === '/api/agent/status') {
      return sendJson(res, 200, await queue.readStatus());
    }

    if (pathname === '/api/agent/start' && req.method === 'POST') {
      const body = await readBody(req);
      const status = await queue.readStatus();
      if (status.alive && !body.elevated) {
        return sendJson(res, 200, { ok: true, already: true, status });
      }
      const started = await startWorker(!!body.elevated);
      return sendJson(res, 200, { ok: true, ...started });
    }

    if (pathname === '/api/agent/requests' && req.method === 'GET') {
      const limit = clamp(url.searchParams.get('limit'), 1, 200, 50);
      return sendJson(res, 200, { ok: true, requests: await queue.listRequests(limit) });
    }

    const reqMatch = pathname.match(/^\/api\/agent\/requests\/([0-9a-zA-Z-]+)$/);
    if (reqMatch && req.method === 'GET') {
      const r = await queue.getRequest(reqMatch[1]);
      if (!r) return sendJson(res, 404, { ok: false, error: 'Заявка не найдена' });
      return sendJson(res, 200, { ok: true, request: r });
    }

    const resultMatch = pathname.match(/^\/api\/agent\/requests\/([0-9a-zA-Z-]+)\/result$/);
    if (resultMatch && req.method === 'POST') {
      const body = await readBody(req);
      if (!['done', 'failed', 'needs_agent'].includes(body.status)) {
        return sendJson(res, 400, { ok: false, error: 'Некорректный статус' });
      }
      const updated = await queue.finishRequest(resultMatch[1], {
        status: body.status,
        result: body.result || null,
        error: body.error || null
      });
      if (!updated) return sendJson(res, 404, { ok: false, error: 'Заявка не найдена' });
      return sendJson(res, 200, { ok: true, request: updated });
    }

    if (pathname === '/api/history') {
      const limit = clamp(url.searchParams.get('limit'), 1, 200, 30);
      const all = await queue.listRequests(200);
      const finished = all
        .filter((r) => ['done', 'failed', 'needs_agent'].includes(r.status))
        .slice(0, limit);
      return sendJson(res, 200, { ok: true, requests: finished });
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
    // Auto-start the agent so the UI always has somebody to receive requests.
    const st = await queue.readStatus();
    if (!st.alive) startWorker(false).catch(() => {});
  });
}

listen();
