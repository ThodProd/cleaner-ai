'use strict';

/**
 * Move selected paths into one target folder.
 *
 * Used by the agent for "собери всё в одну папку" style tasks. Every source
 * path goes through the same safety layer as deletion, and a target inside a
 * source path is rejected (otherwise the move would recurse into itself).
 */

const fsp = require('fs').promises;
const path = require('path');
const { prepareDeletion, protectionReason, isSameOrInside } = require('./safety');
const { measurePath } = require('./scanner');

async function moveOne(from, to) {
  try {
    await fsp.rename(from, to);
    return { ok: true };
  } catch (err) {
    if (err.code !== 'EXDEV' && err.code !== 'EPERM') {
      return { ok: false, error: err.message };
    }
  }

  // Cross-device move: copy then remove.
  try {
    await fsp.cp(from, to, { recursive: true, force: true, errorOnExist: false });
    await fsp.rm(from, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 });
    return { ok: true, copied: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function uniqueTarget(targetDir, name) {
  return path.join(targetDir, name);
}

/**
 * @param {string[]} paths
 * @param {string} target
 * @param {{driveRoot?:string, appDir?:string, onProgress?:Function}} opts
 */
async function movePaths(paths, target, opts = {}) {
  const targetDir = path.resolve(target);
  const targetReason = protectionReason(targetDir, { appDir: opts.appDir });
  if (targetReason) {
    return {
      requested: Array.isArray(paths) ? paths.length : 0,
      moved: 0,
      failed: 0,
      movedBytes: 0,
      target: targetDir,
      error: 'Папка назначения защищена: ' + targetReason,
      blocked: [{ path: targetDir, reason: targetReason }],
      results: []
    };
  }

  const prepared = prepareDeletion(paths, { driveRoot: opts.driveRoot, appDir: opts.appDir });

  try {
    const st = await fsp.stat(targetDir);
    if (!st.isDirectory()) {
      return {
        requested: paths.length,
        moved: 0,
        failed: 0,
        movedBytes: 0,
        target: targetDir,
        error: 'Папка назначения не является папкой',
        results: []
      };
    }
  } catch {
    try {
      await fsp.mkdir(targetDir, { recursive: true });
    } catch (err) {
      return {
        requested: paths.length,
        moved: 0,
        failed: 0,
        movedBytes: 0,
        target: targetDir,
        error: 'Не удалось создать папку назначения: ' + err.message,
        results: []
      };
    }
  }

  const results = [];
  const blocked = [...prepared.blocked];

  for (const source of prepared.allowed) {
    if (isSameOrInside(targetDir, source)) {
      blocked.push({ path: source, reason: 'Нельзя переместить папку внутрь самой себя' });
      continue;
    }

    const name = path.basename(source);
    let dest = uniqueTarget(targetDir, name);
    let n = 1;
    while (true) {
      try {
        await fsp.access(dest);
        dest = uniqueTarget(targetDir, `${name} (${n++})`);
      } catch {
        break;
      }
    }

    let size = 0;
    try {
      size = (await measurePath(source)).size;
    } catch {
      /* size is only for reporting */
    }

    const r = await moveOne(source, dest);
    results.push({ path: source, target: dest, ok: r.ok, error: r.error, size });
    if (opts.onProgress) opts.onProgress(results[results.length - 1]);
  }

  const moved = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;
  const movedBytes = results.reduce((s, r) => s + (r.ok ? r.size : 0), 0);

  return {
    requested: Array.isArray(paths) ? paths.length : 0,
    moved,
    failed,
    movedBytes,
    target: targetDir,
    blocked,
    nestedSkipped: prepared.nestedSkipped,
    results
  };
}

module.exports = { movePaths, moveOne };
