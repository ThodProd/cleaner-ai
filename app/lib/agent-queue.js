'use strict';

/**
 * File-based queue between the web UI and the deleting agent.
 *
 * Web UI -> POST /api/agent/request -> data/queue/req-<id>.json (status=pending)
 * Agent   -> claims file, deletes, writes status=done/failed back.
 * UI      -> polls /api/agent/requests/<id>.
 *
 * The protocol is intentionally plain JSON on disk: any external AI agent
 * can read the queue without touching the server (see AGENTS.md).
 */

const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

const HEARTBEAT_STALE_MS = 20 * 1000;
const KEEP_FINISHED = 100;

function dataDir() {
  return process.env.CLEANER_DATA_DIR || path.join(__dirname, '..', 'data');
}

function queueDir() {
  return path.join(dataDir(), 'queue');
}

function statusFile() {
  return path.join(dataDir(), 'agent-status.json');
}

async function ensureDirs() {
  await fsp.mkdir(queueDir(), { recursive: true });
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

async function createRequest(payload) {
  await ensureDirs();
  const id = newId();
  const items = Array.isArray(payload.paths)
    ? payload.paths.map((p) => ({
        path: String(p.path || p),
        name: String(p.name || path.basename(String(p.path || p))),
        size: Number(p.size) || 0,
        note: String(p.note || '').slice(0, 800)
      }))
    : [];

  const req = {
    id,
    protocol: 1,
    createdAt: new Date().toISOString(),
    status: 'pending',
    mode: payload.mode === 'permanent' ? 'permanent' : 'recycle',
    driveRoot: payload.driveRoot || null,
    source: payload.source || 'web',
    items,
    totalCount: items.length,
    totalSize: items.reduce((s, i) => s + i.size, 0),
    note: payload.note || '',
    result: null,
    error: null
  };

  await writeJsonAtomic(path.join(queueDir(), `req-${id}.json`), req);
  return req;
}

async function listFiles() {
  await ensureDirs();
  try {
    return (await fsp.readdir(queueDir())).filter((f) => f.startsWith('req-') && f.endsWith('.json'));
  } catch {
    return [];
  }
}

async function listRequests(limit = 50) {
  const files = await listFiles();
  const all = [];
  for (const f of files) {
    const r = await readJson(path.join(queueDir(), f));
    if (r) all.push(r);
  }
  return all.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, limit);
}

async function getRequest(id) {
  if (!id || !/^[0-9a-zA-Z-]+$/.test(id)) return null;
  for (const f of await listFiles()) {
    if (!f.includes(id)) continue;
    const r = await readJson(path.join(queueDir(), f));
    if (r && r.id === id) return r;
  }
  return null;
}

/**
 * Atomically claim the oldest pending request by renaming it to *.working.json.
 */
async function claimNext(worker) {
  const files = (await listFiles()).filter((f) => f.endsWith('.json') && !f.endsWith('.working.json'));
  const pending = [];
  for (const f of files) {
    const r = await readJson(path.join(queueDir(), f));
    if (r && r.status === 'pending') pending.push({ file: f, req: r });
  }
  pending.sort((a, b) => String(a.req.createdAt).localeCompare(String(b.req.createdAt)));

  for (const { file, req } of pending) {
    const from = path.join(queueDir(), file);
    const to = path.join(queueDir(), file.replace(/\.json$/, '.working.json'));
    try {
      await fsp.rename(from, to);
    } catch {
      continue; // someone else claimed it
    }
    req.status = 'working';
    req.claimedAt = new Date().toISOString();
    req.worker = { pid: worker.pid, admin: !!worker.admin, host: worker.host || '' };
    await writeJsonAtomic(to, req);
    return req;
  }
  return null;
}

async function finishRequest(id, patch) {
  for (const f of await listFiles()) {
    if (!f.includes(id)) continue;
    const file = path.join(queueDir(), f);
    const req = await readJson(file);
    if (!req || req.id !== id) continue;
    const updated = {
      ...req,
      ...patch,
      finishedAt: new Date().toISOString()
    };
    const finalName = path.join(queueDir(), `req-${id}.json`);
    await writeJsonAtomic(finalName, updated);
    if (file !== finalName) await fsp.unlink(file).catch(() => {});
    await prune();
    return updated;
  }
  return null;
}

async function prune() {
  const done = [];
  for (const f of await listFiles()) {
    if (f.endsWith('.working.json')) continue;
    const r = await readJson(path.join(queueDir(), f));
    if (r && (r.status === 'done' || r.status === 'failed')) done.push({ f, at: r.finishedAt || r.createdAt });
  }
  done.sort((a, b) => String(b.at).localeCompare(String(a.at)));
  for (const { f } of done.slice(KEEP_FINISHED)) {
    fsp.unlink(path.join(queueDir(), f)).catch(() => {});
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
  queueDir,
  ensureDirs,
  createRequest,
  listRequests,
  getRequest,
  claimNext,
  finishRequest,
  writeStatus,
  readStatus,
  HEARTBEAT_STALE_MS
};
