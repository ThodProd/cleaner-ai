'use strict';

const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const { prepareDeletion, canonical } = require('./safety');
const { measurePath } = require('./scanner');
const { runPowerShellFile, psQuote } = require('./win');

const isWindows = process.platform === 'win32';

/**

/**
 * Send several paths to the Windows Recycle Bin in one PowerShell pass.
 * @returns {Promise<Map<string, {ok:boolean, error?:string}>>}
 */
async function recycleMany(paths) {
  if (!isWindows) throw new Error('Корзина поддерживается только в Windows');

  const file = path.join(os.tmpdir(), `cleaner-ai-recycle-${process.pid}-${Date.now()}.ps1`);
  const body = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    '$paths = @(' + paths.map(psQuote).join(', ') + ')',
    'foreach ($p in $paths) {',
    '  try {',
    '    if (Test-Path -LiteralPath $p -PathType Container) {',
    "      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '    } else {',
    "      [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
    '    }',
    '    Write-Output ("OK`t" + $p)',
    '  } catch {',
    '    Write-Output ("ERR`t" + $p + "`t" + $_.Exception.Message)',
    '  }',
    '}'
  ].join('\r\n');

  await fsp.writeFile(file, '\uFEFF' + body, 'utf8');
  try {
    const { stdout } = await runPowerShellFile(file, { timeout: 10 * 60 * 1000 });
    const map = new Map();
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith('OK\t')) {
        map.set(canonical(line.slice(3)), { ok: true });
      } else if (line.startsWith('ERR\t')) {
        const rest = line.slice(4);
        const idx = rest.indexOf('\t');
        const p = idx === -1 ? rest : rest.slice(0, idx);
        const msg = idx === -1 ? 'Не удалось переместить в корзину' : rest.slice(idx + 1);
        map.set(canonical(p), { ok: false, error: msg });
      }
    }
    return map;
  } finally {
    fsp.unlink(file).catch(() => {});
  }
}

/**
 * Delete a batch of paths.
 *
 * @param {string[]} paths
 * @param {{mode?:'recycle'|'permanent', driveRoot?:string, appDir?:string,
 *          onProgress?: (r:object)=>void}} opts
 */
async function deletePaths(paths, opts = {}) {
  const mode = opts.mode === 'permanent' ? 'permanent' : 'recycle';
  const prepared = prepareDeletion(paths, { driveRoot: opts.driveRoot, appDir: opts.appDir });

  const targets = [];
  for (const p of prepared.allowed) {
    let st = null;
    try {
      st = await fsp.stat(p);
    } catch {
      st = null;
    }
    targets.push({ path: p, exists: !!st, isDir: st ? st.isDirectory() : false });
  }

  const existing = targets.filter((t) => t.exists).map((t) => t.path);
  const results = [];

  // Missing paths are reported instead of silently ignored.
  for (const t of targets.filter((x) => !x.exists)) {
    results.push({ path: t.path, ok: false, error: 'Путь не найден', size: 0 });
    if (opts.onProgress) opts.onProgress(results[results.length - 1]);
  }

  if (existing.length) {
    // Measure before, so "freed" is meaningful even for big trees.
    const sizes = new Map();
    for (const p of existing) {
      try {
        const m = await measurePath(p);
        sizes.set(canonical(p), m.size);
      } catch {
        sizes.set(canonical(p), 0);
      }
    }

    if (mode === 'recycle') {
      const map = await recycleMany(existing);
      for (const p of existing) {
        const key = canonical(p);
        const r = map.get(key) || { ok: false, error: 'Корзина не подтвердила операцию' };
        results.push({ path: p, ok: r.ok, error: r.error, size: sizes.get(key) || 0 });
        if (opts.onProgress) opts.onProgress(results[results.length - 1]);
      }
    } else {
      for (const p of existing) {
        try {
          await fsp.rm(p, { recursive: true, force: true, maxRetries: 2, retryDelay: 120 });
          results.push({ path: p, ok: true, size: sizes.get(canonical(p)) || 0 });
        } catch (err) {
          results.push({ path: p, ok: false, error: err.message, size: sizes.get(canonical(p)) || 0 });
        }
        if (opts.onProgress) opts.onProgress(results[results.length - 1]);
      }
    }
  }

  const freedBytes = results.reduce((s, r) => s + (r.ok ? r.size : 0), 0);
  const deleted = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok).length;

  return {
    mode,
    requested: Array.isArray(paths) ? paths.length : 0,
    deleted,
    failed,
    freedBytes,
    blocked: prepared.blocked,
    nestedSkipped: prepared.nestedSkipped,
    results
  };
}

module.exports = { deletePaths, recycleMany };
