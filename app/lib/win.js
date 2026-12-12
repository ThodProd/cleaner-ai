'use strict';

const { execFile } = require('child_process');
const os = require('os');

function isWindows() {
  return process.platform === 'win32';
}

/** Quote a value for a single-quoted PowerShell string. */
function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

/**
 * Run a PowerShell snippet and capture output.
 * @returns {Promise<{code:number, stdout:string, stderr:string}>}
 */
function runPowerShell(script, { timeout = 120000 } = {}) {
  if (!isWindows()) {
    return Promise.resolve({ code: 1, stdout: '', stderr: 'PowerShell доступен только в Windows' });
  }
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || ''
        });
      }
    );
  });
}

/**
 * Launch a PowerShell script file with BOM-safe encoding.
 */
function runPowerShellFile(file, { timeout = 10 * 60 * 1000 } = {}) {
  if (!isWindows()) {
    return Promise.resolve({ code: 1, stdout: '', stderr: 'PowerShell доступен только в Windows' });
  }
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file],
      { windowsHide: true, maxBuffer: 16 * 1024 * 1024, timeout },
      (err, stdout, stderr) => {
        resolve({
          code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
          stdout: stdout || '',
          stderr: stderr || ''
        });
      }
    );
  });
}

let adminCache = null;

async function isAdmin() {
  if (adminCache !== null) return adminCache;
  if (!isWindows()) {
    adminCache = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
    return adminCache;
  }
  const { stdout } = await runPowerShell(
    '([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)'
  );
  adminCache = stdout.trim().toLowerCase() === 'true';
  return adminCache;
}

function hostName() {
  return os.hostname();
}

module.exports = { isWindows, psQuote, runPowerShell, runPowerShellFile, isAdmin, hostName };
