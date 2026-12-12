'use strict';

const fsp = require('fs').promises;
const { isWindows, runPowerShell } = require('./win');

const TYPE_NAMES = {
  2: 'removable',
  3: 'fixed',
  4: 'network',
  5: 'cdrom',
  6: 'ram'
};

let cache = { at: 0, list: [] };
const CACHE_MS = 15000;

function toDrive(letter, label, type, total, free) {
  const totalBytes = Number(total) || 0;
  const freeBytes = Number(free) || 0;
  return {
    letter: letter.toUpperCase(),
    root: letter.toUpperCase() + ':\\',
    label: label || '',
    type: type || 'fixed',
    total: totalBytes,
    free: freeBytes,
    used: Math.max(0, totalBytes - freeBytes),
    percent: totalBytes ? Math.round(((totalBytes - freeBytes) / totalBytes) * 100) : 0
  };
}

async function listDrivesWindows() {
  const script =
    'Get-CimInstance Win32_LogicalDisk | Where-Object { $_.DriveType -in 2,3 } | ' +
    'Select-Object DeviceID,VolumeName,DriveType,Size,FreeSpace | ConvertTo-Json -Compress';
  const { stdout } = await runPowerShell(script, { timeout: 20000 });
  if (!stdout.trim()) return [];
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows
    .filter((r) => r && r.DeviceID)
    .map((r) =>
      toDrive(
        String(r.DeviceID).replace(':', ''),
        r.VolumeName || '',
        TYPE_NAMES[r.DriveType] || 'fixed',
        r.Size,
        r.FreeSpace
      )
    )
    .sort((a, b) => a.letter.localeCompare(b.letter));
}

async function listDrivesPosix() {
  try {
    const st = await fsp.statfs('/');
    return [toDrive('/', '', 'fixed', st.blocks * st.bsize, st.bavail * st.bsize)].map((d) => ({
      ...d,
      letter: '/',
      root: '/'
    }));
  } catch {
    return [];
  }
}

/**
 * @param {boolean} force bypass the short cache
 */
async function listDrives(force = false) {
  if (!force && Date.now() - cache.at < CACHE_MS) return cache.list;
  let list = [];
  try {
    list = isWindows() ? await listDrivesWindows() : await listDrivesPosix();
  } catch {
    list = [];
  }
  cache = { at: Date.now(), list };
  return list;
}

async function getDrive(letterOrRoot, force = false) {
  const drives = await listDrives(force);
  if (!letterOrRoot) return null;
  const key = String(letterOrRoot).replace(/[\\/:]/g, '').toUpperCase();
  return drives.find((d) => d.letter === key || d.root.toUpperCase() === String(letterOrRoot).toUpperCase()) || null;
}

module.exports = { listDrives, getDrive };
