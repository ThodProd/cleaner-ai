'use strict';

/**
 * Safety layer: decides what may be deleted.
 * Runs on the server for every deletion, regardless of what the UI sends.
 */

const path = require('path');

const WINDOWS_PROTECTED = [
  /^[a-z]:\\?$/i, // drive root
  /^[a-z]:\\windows(\\|$)/i,
  /^[a-z]:\\program files( \(x86\))?(\\|$)/i,
  /^[a-z]:\\programdata(\\|$)/i,
  /^[a-z]:\\users\\?$/i,
  /^[a-z]:\\users\\[^\\]+\\?$/i, // user profile root
  /^[a-z]:\\recovery(\\|$)/i,
  /^[a-z]:\\system volume information(\\|$)/i,
  /^[a-z]:\\\$recycle\.bin(\\|$)/i,
  /^[a-z]:\\config\.msi(\\|$)/i,
  /^[a-z]:\\boot(\\|$)/i,
  /^[a-z]:\\efi(\\|$)/i,
  /(^|\\)(pagefile\.sys|hiberfil\.sys|swapfile\.sys)$/i,
  /(^|\\)(bootmgr|bootnxt)$/i,
  /(^|\\)dumpstack\.log(\.tmp)?$/i
];

const POSIX_PROTECTED = [
  /^\/$/,
  /^\/(etc|usr|bin|sbin|boot|dev|proc|sys|var|lib|lib64|opt|root|System|Library|Applications)(\/|$)/
];

function isWindows() {
  return process.platform === 'win32';
}

function canonical(p) {
  const resolved = path.resolve(p);
  return isWindows() ? resolved.toLowerCase() : resolved;
}

function isSameOrInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * @returns {string|null} human reason why the path is protected, or null.
 */
function protectionReason(input, opts = {}) {
  if (typeof input !== 'string' || !input.trim()) return 'Пустой путь';
  if (input.includes('\0')) return 'Некорректный путь';

  const resolved = path.resolve(input);
  if (!path.isAbsolute(input)) return 'Путь должен быть абсолютным';

  if (opts.driveRoot) {
    const drive = path.resolve(opts.driveRoot);
    if (canonical(resolved) === canonical(drive)) return 'Корень диска удалять нельзя';
    if (!isSameOrInside(resolved, drive)) return 'Путь находится вне выбранного диска';
  }

  if (isWindows()) {
    for (const re of WINDOWS_PROTECTED) {
      if (re.test(resolved)) return 'Защищённый системный путь';
    }
  } else {
    for (const re of POSIX_PROTECTED) {
      if (re.test(resolved)) return 'Защищённый системный путь';
    }
  }

  if (opts.appDir) {
    const app = path.resolve(opts.appDir);
    if (canonical(resolved) === canonical(app) || isSameOrInside(resolved, app)) {
      return 'Это папка самого инструмента';
    }
    // Never delete an ancestor of the running app either.
    if (isSameOrInside(app, resolved)) return 'Это родительская папка инструмента';
  }

  return null;
}

/**
 * Validate a batch, de-duplicate nested items and split into allowed/blocked.
 */
function prepareDeletion(paths, opts = {}) {
  const blocked = [];
  const accepted = new Map();

  for (const raw of Array.isArray(paths) ? paths : []) {
    const reason = protectionReason(raw, opts);
    if (reason) {
      blocked.push({ path: raw, reason });
      continue;
    }
    const resolved = path.resolve(raw);
    accepted.set(canonical(resolved), resolved);
  }

  const list = [...accepted.values()].sort((a, b) => a.length - b.length);
  const allowed = [];
  let nestedSkipped = 0;

  for (const p of list) {
    if (allowed.some((parent) => isSameOrInside(p, parent))) {
      nestedSkipped++;
      continue;
    }
    allowed.push(p);
  }

  return { allowed, blocked, nestedSkipped };
}

module.exports = {
  prepareDeletion,
  protectionReason,
  isSameOrInside,
  canonical
};
