'use strict';

const os = require('os');
const path = require('path');
const { isWindows, runPowerShell, isAdmin } = require('./win');

/**
 * System-wide cleanup actions that cannot be expressed as "delete folder X"
 * (locked files, services, OS settings).
 */
const ACTIONS = {
  'empty-recycle': {
    id: 'empty-recycle',
    title: 'Очистить корзину',
    desc: 'Удаляет содержимое корзины на всех дисках (или на выбранном).',
    admin: false,
    danger: 'low'
  },
  'clear-temp': {
    id: 'clear-temp',
    title: 'Очистить папки Temp',
    desc: 'Временные файлы Windows и пользователя. Файлы, занятые программами, пропускаются.',
    admin: true,
    danger: 'low'
  },
  'hibernate-off': {
    id: 'hibernate-off',
    title: 'Отключить спящий режим',
    desc: 'Удаляет hiberfil.sys (обычно несколько ГБ). Спящий режим перестанет работать.',
    admin: true,
    danger: 'medium'
  },
  'windows-update-cache': {
    id: 'windows-update-cache',
    title: 'Кэш обновлений Windows',
    desc: 'Очищает SoftwareDistribution\\Download. Обновления скачаются заново при необходимости.',
    admin: true,
    danger: 'low'
  },
  'delivery-optimization': {
    id: 'delivery-optimization',
    title: 'Кэш доставки обновлений',
    desc: 'Кэш Delivery Optimization, который Windows использует для раздачи обновлений.',
    admin: true,
    danger: 'low'
  }
};

function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function lastNumber(stdout) {
  const lines = String(stdout).trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const n = Number(lines[i].trim());
    if (Number.isFinite(n)) return n;
  }
  return 0;
}

async function runAction(id, opts = {}) {
  const action = ACTIONS[id];
  if (!action) return { ok: false, error: 'Неизвестное действие' };
  if (!isWindows()) return { ok: false, error: 'Действие доступно только в Windows' };

  if (action.admin) {
    const admin = await isAdmin();
    if (!admin) {
      return {
        ok: false,
        needsAdmin: true,
        error: 'Требуются права администратора. Перезапусти инструмент от имени администратора.'
      };
    }
  }

  if (id === 'empty-recycle') {
    const letter = opts.drive && /^[A-Za-z]$/.test(String(opts.drive)) ? String(opts.drive).toUpperCase() : null;
    const script = letter
      ? `Clear-RecycleBin -DriveLetter ${psQuote(letter)} -Force -ErrorAction SilentlyContinue`
      : 'Clear-RecycleBin -Force -ErrorAction SilentlyContinue';
    await runPowerShell(script, { timeout: 120000 });
    return { ok: true, message: 'Корзина очищена' };
  }

  if (id === 'clear-temp') {
    const targets = [os.tmpdir(), path.join(process.env.SystemRoot || 'C:\\Windows', 'Temp')];
    const script = [
      '$targets = @(' + targets.map(psQuote).join(', ') + ')',
      '$freed = 0',
      'foreach ($t in $targets) {',
      '  if (Test-Path -LiteralPath $t) {',
      '    Get-ChildItem -LiteralPath $t -Force -ErrorAction SilentlyContinue | ForEach-Object {',
      '      try {',
      '        $s = 0',
      '        if ($_.PSIsContainer) {',
      '          $s = [int64]((Get-ChildItem -LiteralPath $_.FullName -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum)',
      '        } else { $s = [int64]$_.Length }',
      '        Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue',
      '        $freed += $s',
      '      } catch {}',
      '    }',
      '  }',
      '}',
      'Write-Output $freed'
    ].join('\r\n');
    const { stdout } = await runPowerShell(script, { timeout: 10 * 60 * 1000 });
    return { ok: true, freedBytes: lastNumber(stdout), message: 'Временные файлы очищены' };
  }

  if (id === 'hibernate-off') {
    const script = [
      '$before = 0',
      "if (Test-Path -LiteralPath 'C:\\hiberfil.sys') { $before = [int64](Get-Item -LiteralPath 'C:\\hiberfil.sys' -Force).Length }",
      'powercfg -h off',
      '$after = 0',
      "if (Test-Path -LiteralPath 'C:\\hiberfil.sys') { $after = [int64](Get-Item -LiteralPath 'C:\\hiberfil.sys' -Force).Length }",
      'Write-Output ($before - $after)'
    ].join('\r\n');
    const { stdout } = await runPowerShell(script, { timeout: 120000 });
    return { ok: true, freedBytes: lastNumber(stdout), message: 'Спящий режим отключён, hiberfil.sys удалён' };
  }

  if (id === 'windows-update-cache') {
    const script = [
      '$p = "$env:SystemRoot\\SoftwareDistribution\\Download"',
      '$before = 0',
      'if (Test-Path -LiteralPath $p) { $before = [int64]((Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum) }',
      'Stop-Service wuauserv -Force -ErrorAction SilentlyContinue',
      'Stop-Service bits -Force -ErrorAction SilentlyContinue',
      'if (Test-Path -LiteralPath $p) { Get-ChildItem -LiteralPath $p -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue }',
      'Start-Service wuauserv -ErrorAction SilentlyContinue',
      'Start-Service bits -ErrorAction SilentlyContinue',
      'Write-Output $before'
    ].join('\r\n');
    const { stdout } = await runPowerShell(script, { timeout: 10 * 60 * 1000 });
    return { ok: true, freedBytes: lastNumber(stdout), message: 'Кэш обновлений очищен' };
  }

  if (id === 'delivery-optimization') {
    const script = [
      '$p = "$env:SystemRoot\\ServiceProfiles\\NetworkService\\AppData\\Local\\Microsoft\\Windows\\DeliveryOptimization\\Cache"',
      '$before = 0',
      'if (Test-Path -LiteralPath $p) { $before = [int64]((Get-ChildItem -LiteralPath $p -Recurse -Force -File -ErrorAction SilentlyContinue | Measure-Object -Property Length -Sum).Sum) }',
      'try { Delete-DeliveryOptimizationCache -Force -ErrorAction SilentlyContinue } catch {}',
      'Write-Output $before'
    ].join('\r\n');
    const { stdout } = await runPowerShell(script, { timeout: 5 * 60 * 1000 });
    return { ok: true, freedBytes: lastNumber(stdout), message: 'Кэш доставки очищен' };
  }

  return { ok: false, error: 'Действие не реализовано' };
}

function listActions() {
  return Object.values(ACTIONS);
}

module.exports = { ACTIONS, listActions, runAction };
