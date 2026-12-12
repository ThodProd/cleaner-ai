'use strict';

/**
 * Agent scan: turns a raw disk tree into an actionable cleaning map.
 *
 * This is the local brain of the agent. It never returns "delete D:\Steam".
 * It finds concrete things:
 *   - each Steam/Epic/GOG game as its own item,
 *   - AI models by file,
 *   - regenerable build junk (node_modules, dist, target, ...),
 *   - caches, installers, archives, media, heavy files,
 *   - empty folders and protected system files.
 *
 * The result is a list of groups with items that are ready for selection and
 * for per-folder prompts. An external AI agent may replace this result with
 * its own structure at any time (see AGENTS.md).
 */

const path = require('path');
const fsp = require('fs').promises;
const { execFile } = require('child_process');
const { scanRoot } = require('./scanner');
const { AI_EXT, INSTALLER_EXT, MEDIA_EXT, ARCHIVE_EXT, CACHE_SEGMENTS } = require('./categorize');
const { protectionReason } = require('./safety');

const APP_ROOT = path.resolve(__dirname, '..', '..');

const MB = 1024 * 1024;
const GB = 1024 * MB;

const MIN_GAME = 50 * MB;
const MIN_MODEL = 80 * MB;
const MIN_MODEL_DIR = 500 * MB;
const MIN_DEV = 15 * MB;
const MIN_CACHE = 80 * MB;
const MIN_INSTALLER = 80 * MB;
const MIN_MEDIA = 200 * MB;
const MIN_HEAVY = 1 * GB;
const MIN_OLD_FILE = 50 * MB;
const MIN_OLD_DIR = 200 * MB;
const MAX_OLD = 120;
const DAY = 24 * 60 * 60 * 1000;
const MAX_ITEMS_PER_GROUP = 120;
const MAX_EMPTY = 80;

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

const DEV_JUNK = new Set([
  'node_modules',
  '.next',
  '.nuxt',
  '.svelte-kit',
  '.parcel-cache',
  '.turbo',
  'dist',
  'build',
  'out',
  'target',
  'obj',
  '.venv',
  'venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'coverage',
  '.cache',
  '.gradle',
  '.vs',
  'cmake-build-debug',
  'cmake-build-release'
]);

const MEDIA_DIRS = new Set(['videos', 'video', 'movies', 'music', 'photos', 'pictures', 'media']);

// Folders a user keeps portable programs in. They are shown as their own
// category so that nothing on the disk stays invisible.
const APP_DIR_NAMES = new Set([
  'programs',
  'programms',
  'program',
  'portable',
  'portable apps',
  'apps',
  'applications',
  'tools',
  'software',
  'soft',
  'utilities',
  'utils'
]);

// Launcher containers stay out of "other": their games are already separate
// items, and the whole Steam/Epic folder must never be offered as one piece.
const CONTAINER_NAMES = new Set([
  'steam',
  'steamlibrary',
  'steam library',
  'steamapps',
  'epic games',
  'gog games',
  'games',
  'game',
  'riot games',
  'origin games',
  'ea games',
  'ubisoft',
  'ubisoft game launcher'
]);

// Recognising a game/repack installed outside Steam/Epic/GOG. A torrent game
// often has an exe plus .pak/.bin data; without this pass each big file would
// be shown as a separate installer/media item and the game would be split.
const GAME_MARKER_FILES = new Set([
  'steam_api.dll',
  'steam_api64.dll',
  'steam_appid.txt',
  'unityplayer.dll',
  'ue4game.exe',
  'ue5game.exe'
]);
const GAME_MARKER_DIRS = new Set(['engine', 'content', 'binaries', 'win64', 'win32']);
const GAME_DATA_EXT = new Set(['.pak', '.uasset', '.umap', '.assets', '.bundle', '.big', '.vpk', '.wad', '.bsa', '.ba2']);
const REPACK_EXE = new Set(['setup.exe', 'install.exe', 'installer.exe', 'autorun.exe']);
const REPACK_DATA_EXT = new Set(['.bin', '.cab', '.dat', '.iso', '.mdf', '.nrg', '.wim', '.001']);

// "Old" must never mean "personal" or "still needed". Private documents,
// media, saves and projects are excluded even when untouched for years.
const PERSONAL_SEGMENTS = new Set([
  'documents',
  'desktop',
  'downloads',
  'pictures',
  'photos',
  'videos',
  'music',
  'onedrive',
  'dropbox',
  'saved games',
  'savedgames',
  'savegames',
  'saves',
  'savegame',
  'userdata',
  'profiles',
  'profile'
]);
const DOC_EXT = new Set(['.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.pdf', '.rtf', '.odt', '.epub', '.psd', '.ai', '.kra']);
const SOURCE_EXT = new Set(['.js', '.ts', '.jsx', '.tsx', '.py', '.cs', '.cpp', '.c', '.h', '.java', '.go', '.rs', '.rb', '.php', '.swift', '.kt', '.sql', '.md', '.json', '.toml', '.yml', '.yaml']);
// Files that make a folder a working project. Such a folder is never offered
// as "old garbage" — the sources may simply not have been touched for a while.
const PROJECT_MARKERS = new Set(['.git', '.svn', 'package.json', 'go.mod', 'cargo.toml', 'requirements.txt', 'pyproject.toml', 'composer.json', 'pom.xml', 'build.gradle', 'cmakelists.txt']);

function hasAny(set, names) {
  return names.some((n) => set.has(n));
}

async function inspectFolder(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  const dirs = new Set();
  const files = new Set();
  const exts = new Set();
  let exe = false;
  let dlls = 0;
  for (const e of entries) {
    const name = lower(e.name);
    if (e.isDirectory()) {
      dirs.add(name);
      continue;
    }
    if (!e.isFile()) continue;
    files.add(name);
    const ext = extOf(e.name);
    exts.add(ext);
    if (ext === '.exe') exe = true;
    if (ext === '.dll') dlls++;
  }
  return { dirs, files, exts, exe, dlls };
}

/** Classify a folder as one whole game, repack or portable app. */
function classifyFolder(info) {
  if (hasAny(info.files, [...GAME_MARKER_FILES])) return 'game';
  const gameData = hasAny(info.exts, [...GAME_DATA_EXT]);
  const engineish =
    (info.dirs.has('engine') && info.dirs.has('content')) ||
    (info.dirs.has('binaries') && (info.dirs.has('content') || info.dirs.has('win64') || info.dirs.has('win32') || info.exe));
  if (gameData || engineish) return 'game';

  if (hasAny(info.files, [...REPACK_EXE]) && hasAny(info.exts, [...REPACK_DATA_EXT])) return 'repack';
  if (info.exe && (info.dlls >= 1 || info.dirs.has('data') || info.dirs.has('assets') || info.dirs.has('mods'))) {
    return 'folder';
  }
  return null;
}


const GROUPS = {
  games: {
    title: 'Игры — по одной',
    icon: '🎮',
    desc: 'Каждая игра отдельным пунктом. Удаляйте только ненужные; сам Steam/лаунчер не трогаем.'
  },
  ai: {
    title: 'ИИ-модели и датасеты',
    icon: '🧠',
    desc: 'Модели можно скачать заново, но это большой трафик. Промптом уточните, какую именно убрать.'
  },
  dev: {
    title: 'Сборочный мусор в проектах',
    icon: '🧱',
    desc: 'node_modules, dist, build, target и подобное. Пересоздаётся сборкой — исходники не трогаем.'
  },
  apps: {
    title: 'Программы и портативные приложения',
    icon: '🧩',
    desc: 'Папки с программами (Programs, Portable, Tools). Агент не трогает их без вашего выбора.'
  },
  old: {
    title: 'Старые и давно не использованные файлы',
    icon: '🕰️',
    desc: 'Не изменялись очень давно. Возраст считается относительно возраста Windows; личные папки, сохранения, медиа и проекты сюда не попадают.'
  },
  cache: {
    title: 'Кэши и временные данные',
    icon: '🧹',
    desc: 'Программы пересоздадут это сами.'
  },
  installers: {
    title: 'Установщики и архивы',
    icon: '📦',
    desc: 'ISO, MSI, EXE, ZIP, RAR. Обычно скачиваются заново.'
  },
  media: {
    title: 'Медиа',
    icon: '🎬',
    desc: 'Видео, музыка, фото. Личные данные — проверяйте перед удалением.'
  },
  heavy: {
    title: 'Тяжёлые места',
    icon: '🪨',
    desc: 'Крупные папки и файлы, которые агент не смог отнести к категории. Уточните промптом, что внутри оставить.'
  },
  empty: {
    title: 'Пустые папки',
    icon: '🕳️',
    desc: '0 байт. Место не освободят, но убирают хлам в структуре.'
  },
  system: {
    title: 'Системные файлы',
    icon: '⚙️',
    desc: 'Защищены. Удаляются только через настройки Windows или быстрые действия.'
  },
  other: {
    title: 'Остальные папки',
    icon: '📁',
    desc: 'Всё, что не попало в известные категории. Ничего не скрыто: папку можно открыть и уточнить промптом.'
  }
};

function lower(p) {
  return String(p || '').toLowerCase();
}

function isUnder(child, parent) {
  const c = lower(child);
  const p = lower(parent);
  return c !== p && c.startsWith(p.replace(/[\\/]+$/, '') + (p.includes('/') && !p.includes('\\') ? '/' : '\\'));
}

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i).toLowerCase() : '';
}

function baseName(p) {
  return path.basename(String(p).replace(/[\\/]+$/, ''));
}

/** Human age: 3 дня, 7 месяцев, 2,4 года. */
function fmtAge(days) {
  const d = Math.max(0, Number(days) || 0);
  if (d < 1) return 'сегодня';
  if (d < 45) return `${Math.round(d)} дн`;
  if (d < 365) return `${Math.round(d / 30)} мес`;
  const years = d / 365;
  return `${years.toFixed(years >= 10 ? 0 : 1).replace('.', ',')} г`;
}

/** When Windows was installed — the yardstick for "this file is old". */
async function windowsInstalledAt() {
  if (process.platform !== 'win32') return 0;

  // Registry is authoritative: file timestamps get rewritten by updates.
  const fromRegistry = await new Promise((resolve) => {
    execFile(
      'reg.exe',
      ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion', '/v', 'InstallDate'],
      { windowsHide: true },
      (err, stdout) => {
        if (err || !stdout) return resolve(0);
        const m = String(stdout).match(/InstallDate\s+REG_DWORD\s+0x([0-9a-f]+)/i);
        if (!m) return resolve(0);
        const seconds = parseInt(m[1], 16);
        resolve(seconds > 0 ? seconds * 1000 : 0);
      }
    );
  });
  if (fromRegistry && fromRegistry < Date.now()) return fromRegistry;

  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const probes = [sysRoot, path.join(sysRoot, 'System32', 'ntoskrnl.exe')];
  for (const probe of probes) {
    try {
      const st = await fsp.stat(probe);
      const born = st.birthtimeMs || st.ctimeMs;
      if (born && born > 0 && born < Date.now()) return born;
    } catch {
      /* try the next probe */
    }
  }
  return 0;
}

/**
 * Cutting age for "old" files.
 *
 * On a fresh Windows half a year of silence is already suspicious; on a machine
 * that lives for 6 years, a file untouched for a year is perfectly normal. So
 * the threshold grows with the age of the installation: half of it, clamped to
 * 60 days … 3 years. That way "old" means old for THIS computer.
 */
function oldThresholdDays(osAgeDays) {
  if (!osAgeDays || osAgeDays <= 0) return 365;
  return Math.min(1095, Math.max(60, Math.round(osAgeDays / 2)));
}

function inPersonalArea(p) {
  const parts = lower(p).split(/[\\/]+/).filter(Boolean);
  return parts.some((part) => PERSONAL_SEGMENTS.has(part));
}

/** 1 папка / 2 папки / 5 папок */
function pluralRu(n, one, few, many) {
  const value = Math.abs(Number(n) || 0) % 100;
  const last = value % 10;
  if (value > 10 && value < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
}

function fmtBytes(n) {
  const b = Number(n) || 0;
  if (b < 1024) return b + ' Б';
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let v = b;
  let i = -1;
  do {
    v /= 1024;
    i++;
  } while (v >= 1024 && i < units.length - 1);
  return `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2).replace('.', ',')} ${units[i]}`;
}

/** Flatten the scanned tree into a list with parent links. */
function flatten(nodes, out = [], depth = 0) {
  for (const n of nodes || []) {
    out.push({ node: n, depth });
    if (n.children && n.children.length) flatten(n.children, out, depth + 1);
  }
  return out;
}

function summarizeChildren(node, levels = 2, max = 25) {
  const kids = (node.children || []).filter((c) => c.size > 0 || c.kind === 'dir');
  return kids.slice(0, max).map((c) => ({
    name: c.name,
    path: c.path,
    kind: c.kind,
    size: c.size,
    children: levels > 1 ? summarizeChildren(c, levels - 1, 10) : []
  }));
}

function itemFromNode(node, group, name, hint, safety, badge, extra = {}) {
  return {
    id: node.path,
    name: name || node.name,
    path: node.path,
    kind: node.kind,
    size: node.size,
    group,
    safety: safety || 'review',
    badge: badge || '',
    hint: hint || '',
    children: summarizeChildren(node),
    ...extra
  };
}

async function analyze(root, opts = {}) {
  const startedAt = Date.now();
  const signal = opts.signal || { cancelled: false };
  const drive = opts.drive || {};
  const onProgress = opts.onProgress || (() => {});
  const limit = (list, n = MAX_ITEMS_PER_GROUP) => list.slice(0, n);

  const checkCancel = () => {
    if (signal.cancelled || (opts.shouldCancel && opts.shouldCancel())) {
      const err = new Error('Задача отменена');
      err.code = 'CANCELLED';
      throw err;
    }
  };

  onProgress(1, 'Агент читает структуру диска…');

  const tree = await scanRoot(root, {
    maxDepth: opts.maxDepth || 5,
    largeFileBytes: 20 * MB,
    skipNames: SYSTEM_SKIP,
    concurrency: opts.concurrency || 4,
    signal,
    onProgress: (p) => {
      const pct = p.total ? Math.min(75, 5 + Math.round((p.completed / p.total) * 70)) : 10;
      onProgress(pct, p.current ? `Смотрю: ${p.current}` : 'Сканирую диск…');
    }
  });

  checkCancel();
  onProgress(78, 'Агент раскладывает найденное по разделам…');

  const flat = flatten(tree);
  const candidates = [];
  const itemPaths = [];

  const isInsideItem = (p) => itemPaths.some((x) => lower(p) === lower(x) || isUnder(p, x));
  const hasItemInside = (p) => itemPaths.some((x) => isUnder(x, p));

  function add(node, group, name, hint, safety, badge, extra) {
    if (itemPaths.length >= 900) return null;
    if (!node || node.skipped) return null;
    if (isInsideItem(node.path)) return null;
    if (itemPaths.some((x) => lower(x) === lower(node.path))) return null;
    const item = itemFromNode(node, group, name, hint, safety, badge, extra);
    candidates.push(item);
    itemPaths.push(node.path);
    return item;
  }

  // --- games: every game separately -------------------------------------
  onProgress(80, 'Агент ищет игры и лаунчеры…');
  const gameDirs = flat
    .map((x) => x.node)
    .filter((n) => n.kind === 'dir' && ['steamapps', 'steamlibrary'].includes(lower(n.name)));

  const steamLibraries = flat
    .map((x) => x.node)
    .filter((n) => n.kind === 'dir' && lower(n.name) === 'common' && isUnder(n.path, n.path.replace(/[\\/]common$/i, '')))
    .filter((n) => /steamapps[\\/]common$/i.test(n.path));

  for (const common of steamLibraries) {
    for (const game of common.children || []) {
      if (game.size < MIN_GAME) continue;
      add(game, 'games', game.name, 'Удаляется как игра Steam. Сохранения обычно лежат отдельно — уточните промптом.', 'review', 'игра');
    }
  }

  for (const lib of gameDirs) {
    for (const child of lib.children || []) {
      const name = lower(child.name);
      if (name === 'workshop' && child.size >= MIN_GAME) {
        add(child, 'games', 'Мастерская Steam (workshop)', 'Моды и контент мастерской. Играм могут понадобиться.', 'review', 'моды');
      } else if (name === 'downloading' && child.size >= MIN_GAME) {
        add(child, 'games', 'Недокачанные загрузки Steam', 'Незавершённые загрузки. Обычно безопасно удалить.', 'safe', 'загрузки');
      }
    }
  }

  // Epic / GOG / plain Games folders
  for (const n of flat.map((x) => x.node)) {
    if (n.kind !== 'dir') continue;
    const name = lower(n.name);
    if (['epic games', 'gog games', 'games', 'game'].includes(name)) {
      for (const game of n.children || []) {
        if (game.kind !== 'dir' || game.size < MIN_GAME) continue;
        add(game, 'games', game.name, 'Игра из лаунчера. Уточните промптом, если нужны сохранения.', 'review', 'игра');
      }
    }
  }

  // --- games and repacks outside launchers ------------------------------
  // D:\Torrent\SomeGame or a portable repack is one item, not a pile of
  // .pak/.bin/.iso files. The folder claims its subtree, so later passes do
  // not split it into installers/media/heavy pieces.
  onProgress(82, 'Агент распознаёт игры и репаки вне лаунчеров…');
  let externalGameCount = 0;
  let repackCount = 0;
  let externalAppCount = 0;
  const gameFolderCandidates = flat
    .filter((x) => x.node.kind === 'dir' && !x.node.skipped && x.node.size >= MIN_GAME)
    .filter((x) => x.depth <= 4)
    .map((x) => x.node)
    .filter((n) => !itemPaths.some((p) => lower(p) === lower(n.path)))
    .sort((a, b) => {
      const da = a.path.split(/[\\/]/).length;
      const db = b.path.split(/[\\/]/).length;
      if (da !== db) return da - db;
      return b.size - a.size;
    })
    .slice(0, 300);

  for (const dir of gameFolderCandidates) {
    checkCancel();
    if (isInsideItem(dir.path)) continue;
    let kind = null;
    try {
      kind = classifyFolder(await inspectFolder(dir.path));
    } catch {
      continue;
    }
    if (!kind) continue;
    // A parent that holds several large game folders is a collection, not one
    // game. Do not swallow it; its children will be recognised separately.
    const bigSubdirs = (dir.children || []).filter((c) => c.kind === 'dir' && c.size >= MIN_GAME).length;
    if (bigSubdirs >= 3 && kind !== 'game') continue;

    if (kind === 'game') {
      if (add(dir, 'games', dir.name, 'Игра/репак вне лаунчера. Показывается одной папкой; сохранения уточните промптом.', 'review', 'игра')) externalGameCount++;
    } else if (kind === 'repack') {
      if (add(dir, 'installers', dir.name, 'Папка-репак с установщиком. Показывается целиком, а не отдельными файлами.', 'review', 'репак')) repackCount++;
    } else {
      // exe + dll/data means a program or portable app. Show the whole folder
      // so that its inner data file is never listed as a separate "heavy" item.
      if (
        add(
          dir,
          'apps',
          dir.name,
          'Программа/портативное приложение. Показывается целиком; удаляйте только если действительно не нужна.',
          'review',
          'программа'
        )
      ) {
        externalAppCount++;
      }
    }
  }

  // --- saves awareness --------------------------------------------------
  // Deleting a whole game folder also deletes saves inside it. The agent does
  // not silently move them (that would surprise Steam), but it must tell the
  // user exactly where they are before anything is removed.
  const SAVE_DIR_NAMES = new Set([
    'saves',
    'save',
    'savegame',
    'savegames',
    'saved games',
    'savedata',
    'save data',
    'userdata',
    'profile',
    'profiles'
  ]);
  let savesAnnotated = 0;
  for (const item of candidates) {
    if (savesAnnotated >= 150) break;
    if (item.group !== 'games' || item.kind !== 'dir') continue;
    savesAnnotated++;
    try {
      const entries = await fsp.readdir(item.path, { withFileTypes: true });
      const saves = entries
        .filter((e) => e.isDirectory() && SAVE_DIR_NAMES.has(lower(e.name)))
        .map((e) => path.join(item.path, e.name));
      if (saves.length) {
        item.hasSaves = true;
        item.saves = saves;
        item.hint = `${item.hint} Внутри есть сохранения (${saves.map(baseName).join(', ')}) — без своего промпта они уйдут вместе с игрой.`;
      }
    } catch {
      /* no rights or folder gone — nothing to annotate */
    }
  }

  // --- AI models --------------------------------------------------------
  onProgress(84, 'Агент ищет ИИ-модели…');
  for (const n of flat.map((x) => x.node)) {
    if (n.kind === 'file' && AI_EXT.has(extOf(n.name)) && n.size >= MIN_MODEL) {
      add(n, 'ai', n.name, 'Модель можно скачать заново, но это большой трафик.', 'review', 'модель');
    }
  }
  for (const n of flat.map((x) => x.node)) {
    if (n.kind !== 'dir') continue;
    if (!['models', 'checkpoints', 'loras', 'vae', 'text_encoders', 'diffusion_models', 'ollama', 'lmstudio'].includes(lower(n.name))) continue;
    if (n.size < MIN_MODEL_DIR) continue;
    if (hasItemInside(n.path)) continue;
    add(n, 'ai', n.name, 'Папка с моделями. Промптом уточните, какие модели оставить.', 'review', 'модели');
  }

  // --- build junk in projects ------------------------------------------
  onProgress(87, 'Агент ищет сборочный мусор…');
  const devDirs = flat
    .map((x) => x.node)
    .filter((n) => n.kind === 'dir' && DEV_JUNK.has(lower(n.name)) && n.size >= MIN_DEV)
    .sort((a, b) => a.path.split(/[\\/]/).length - b.path.split(/[\\/]/).length);
  for (const dir of devDirs) {
    const parent = baseName(path.dirname(dir.path));
    const label = parent && lower(parent) !== lower(dir.name) ? `${parent}/${dir.name}` : dir.name;
    add(dir, 'dev', label, 'Пересоздаётся сборкой/установкой. Исходники не трогаем.', 'review', 'мусор');
  }

  // --- caches -----------------------------------------------------------
  onProgress(89, 'Агент ищет кэши…');
  const cacheDirs = flat
    .map((x) => x.node)
    .filter((n) => n.kind === 'dir' && CACHE_SEGMENTS.has(lower(n.name)) && n.size >= MIN_CACHE)
    .sort((a, b) => b.size - a.size);
  for (const dir of cacheDirs) {
    add(dir, 'cache', dir.name, 'Кэш пересоздаётся программой автоматически.', 'safe', 'кэш');
  }

  // --- installers / archives -------------------------------------------
  onProgress(91, 'Агент ищет установщики и архивы…');
  for (const n of flat.map((x) => x.node)) {
    if (n.kind !== 'file' || n.size < MIN_INSTALLER) continue;
    const ext = extOf(n.name);
    if (INSTALLER_EXT.has(ext)) {
      add(n, 'installers', n.name, 'Установщик/образ. Обычно можно скачать заново.', 'review', 'образ');
    } else if (ARCHIVE_EXT.has(ext) && ext !== '.iso') {
      add(n, 'installers', n.name, 'Архив. Проверьте содержимое перед удалением.', 'review', 'архив');
    }
  }

  // --- media ------------------------------------------------------------
  onProgress(93, 'Агент ищет медиа…');
  for (const n of flat.map((x) => x.node)) {
    if (n.kind !== 'file' || n.size < MIN_MEDIA) continue;
    if (!MEDIA_EXT.has(extOf(n.name))) continue;
    add(n, 'media', n.name, 'Медиафайл. Личные данные — проверьте.', 'review', 'медиа');
  }
  for (const n of flat.map((x) => x.node)) {
    if (n.kind !== 'dir' || !MEDIA_DIRS.has(lower(n.name)) || n.size < MIN_HEAVY) continue;
    if (hasItemInside(n.path)) continue;
    add(n, 'media', n.name, 'Папка с медиа. Уточните промптом, что оставить.', 'review', 'медиа');
  }

  // --- old, long untouched files ---------------------------------------
  // Age is measured against the age of this Windows install: on a fresh
  // machine 60 days of silence already means "old", on an old machine the
  // threshold grows up to 3 years. Personal folders, saves, media, documents
  // and projects are never offered here, so "old" cannot destroy what matters.
  onProgress(94, 'Агент смотрит, что давно не менялось…');
  const nowMs = Date.now();
  const osInstalledAt = await windowsInstalledAt();
  const osAgeDays = osInstalledAt ? Math.max(1, (nowMs - osInstalledAt) / DAY) : 0;
  const oldDays = oldThresholdDays(osAgeDays);
  const oldCutoff = nowMs - oldDays * DAY;

  const oldFiles = flat
    .map((x) => x.node)
    .filter((n) => n.kind === 'file' && n.size >= MIN_OLD_FILE && n.mtime > 0 && n.mtime < oldCutoff)
    .filter((n) => !isInsideItem(n.path) && !inPersonalArea(n.path))
    .filter((n) => {
      const ext = extOf(n.name);
      return !MEDIA_EXT.has(ext) && !DOC_EXT.has(ext) && !SOURCE_EXT.has(ext);
    })
    .sort((a, b) => b.size - a.size)
    .slice(0, MAX_OLD);

  const oldFolderCandidates = flat
    .map((x) => x.node)
    .filter((n) => n.kind === 'dir' && n.size >= MIN_OLD_DIR && n.newest > 0 && n.newest < oldCutoff)
    .filter((n) => !isInsideItem(n.path) && !hasItemInside(n.path) && !inPersonalArea(n.path))
    .sort((a, b) => b.size - a.size)
    .slice(0, 200);

  let oldCount = 0;
  const addOld = (node) => {
    if (oldCount >= MAX_OLD) return;
    const last = node.kind === 'file' ? node.mtime : node.newest;
    const ageDays = Math.max(0, Math.round((nowMs - last) / DAY));
    const dateStr = new Date(last).toLocaleDateString('ru-RU');
    const isDir = node.kind === 'dir';
    const hint =
      `${isDir ? 'Папка' : 'Файл'} не менялся с ${dateStr} (${fmtAge(ageDays)}). ` +
      `Это не значит «мусор»: проверьте путь, при сомнении уточните промптом.`;
    const item = add(node, 'old', node.name, hint, 'review', isDir ? 'старая папка' : 'старый файл', {
      ageDays,
      lastModified: new Date(last).toISOString()
    });
    if (item) oldCount++;
  };

  for (const node of oldFiles) addOld(node);

  for (const node of oldFolderCandidates) {
    if (oldCount >= MAX_OLD) break;
    checkCancel();
    if (isInsideItem(node.path) || hasItemInside(node.path)) continue;
    let info = null;
    try {
      info = await inspectFolder(node.path);
    } catch {
      continue;
    }
    // A working project is not garbage just because it is quiet.
    if (hasAny(info.files, [...PROJECT_MARKERS]) || hasAny(info.dirs, [...PROJECT_MARKERS])) continue;
    if (hasAny(info.exts, [...DOC_EXT])) continue;
    addOld(node);
  }

  // --- heavy places (deepest first, no double counting) -----------------
  onProgress(95, 'Агент ищет тяжёлые места…');
  const heavy = flat
    .map((x) => x.node)
    .filter((n) => n.size >= MIN_HEAVY)
    .sort((a, b) => {
      const da = a.path.split(/[\\/]/).length;
      const db = b.path.split(/[\\/]/).length;
      if (da !== db) return db - da;
      return b.size - a.size;
    });
  for (const n of heavy) {
    if (isInsideItem(n.path)) continue;
    if (hasItemInside(n.path)) continue;
    add(n, 'heavy', n.name, 'Тяжёлое место. Промптом уточните, что внутри можно убрать.', 'review', n.kind === 'dir' ? 'папка' : 'файл');
  }

  // On small disks there may be nothing above 1 GB. Still show the biggest
  // remaining places, otherwise the useful "where is the weight" view is empty.
  if (!candidates.some((c) => c.group === 'heavy')) {
    const fallback = flat
      .map((x) => x.node)
      .filter((n) => n.size >= 50 * MB && !isInsideItem(n.path) && !hasItemInside(n.path))
      .sort((a, b) => b.size - a.size)
      .slice(0, 12);
    for (const n of fallback) {
      add(n, 'heavy', n.name, 'Крупное место. Промптом уточните, что внутри можно убрать.', 'review', n.kind === 'dir' ? 'папка' : 'файл');
    }
  }

  // --- empty folders ----------------------------------------------------
  onProgress(97, 'Агент ищет пустые папки…');
  for (const n of flat.map((x) => x.node)) {
    if (candidates.filter((c) => c.group === 'empty').length >= MAX_EMPTY) break;
    if (n.kind !== 'dir' || n.size !== 0 || (n.errors || 0) > 0) continue;
    if (isInsideItem(n.path)) continue;
    add(n, 'empty', n.name, 'Пустая папка (0 Б). Безопасно удалить.', 'safe', 'пусто');
  }

  // --- system files (protected, informational) --------------------------
  const systemNames = new Set(['pagefile.sys', 'hiberfil.sys', 'swapfile.sys']);
  for (const n of flat.map((x) => x.node)) {
    if (n.kind === 'file' && systemNames.has(lower(n.name))) {
      const item = itemFromNode(n, 'system', n.name, 'Системный файл. Удаляется только через настройки Windows.', 'protected', 'система');
      candidates.push(item);
    }
  }

  // --- universal coverage: apps and every remaining top-level folder ----
  // Nothing on the disk should stay invisible. Top-level folders that no
  // category claimed are shown as one item each, and folders like "Programs"
  // get their own category. Launcher containers are skipped on purpose.
  onProgress(98, 'Агент добавляет остальные папки…');
  const topDirs = tree.filter((n) => n.kind === 'dir' && !n.skipped);

  for (const n of topDirs) {
    if (!APP_DIR_NAMES.has(lower(n.name))) continue;
    if (isInsideItem(n.path) || hasItemInside(n.path)) continue;
    add(n, 'apps', n.name, 'Папка с программами/портативными приложениями. Показываю целиком, чтобы ничего не пропало.', 'review', 'программы');
  }

  for (const n of topDirs) {
    if (CONTAINER_NAMES.has(lower(n.name))) continue;
    if (isInsideItem(n.path) || hasItemInside(n.path)) continue;
    if (itemPaths.some((p) => lower(p) === lower(n.path))) continue;
    const reason = protectionReason(n.path, { driveRoot: root, appDir: APP_ROOT });
    add(
      n,
      'other',
      n.name,
      reason || 'Не попало в известные категории. Папка показана целиком — уточните промптом, что внутри убрать.',
      reason ? 'protected' : 'review',
      reason ? 'защищено' : 'папка'
    );
  }

  // --- assemble ---------------------------------------------------------
  const byGroup = new Map();
  for (const item of candidates) {
    if (!byGroup.has(item.group)) byGroup.set(item.group, []);
    byGroup.get(item.group).push(item);
  }

  let groups = [];
  for (const [id, meta] of Object.entries(GROUPS)) {
    const items = (byGroup.get(id) || []).sort((a, b) => b.size - a.size);
    if (!items.length) continue;
    groups.push({
      id,
      title: meta.title,
      icon: meta.icon,
      desc: meta.desc,
      items: limit(items)
    });
  }

  // The global prompt is a coarse filter. It only understands clear requests
  // ("игры не трогать", "только кэш") and never hides something silently:
  // every applied rule is written to notes.
  const promptText = String(opts.prompt || '').trim();
  const notes = [];
  if (promptText) {
    const lowerPrompt = promptText.toLowerCase();
    const rules = [
      { id: 'games', re: /(игр|steam|лаунчер|epic|gog).*(не\s+трога|не\s+удал|не\s+смот|пропуст)|не\s+(трога|удал)\w*\s+(игр|steam|лаунчер)/i, label: 'игры' },
      { id: 'ai', re: /(модел|нейросет|llm|ии).*(не\s+трога|не\s+удал|не\s+смот|пропуст)|не\s+(трога|удал)\w*\s+(модел|нейросет)/i, label: 'ИИ-модели' },
      { id: 'dev', re: /(проект|исходник|код|репозитор).*(не\s+трога|не\s+удал|не\s+смот|пропуст)|не\s+(трога|удал)\w*\s+(проект|исходник|код)/i, label: 'проекты' },
      { id: 'media', re: /(медиа|видео|фото|музык|фильм).*(не\s+трога|не\s+удал|не\s+смот|пропуст)|не\s+(трога|удал)\w*\s+(медиа|видео|фото|музык)/i, label: 'медиа' },
      { id: 'installers', re: /(установщик|образ|iso|архив).*(не\s+трога|не\s+удал|не\s+смот|пропуст)|не\s+(трога|удал)\w*\s+(установщик|образ|iso)/i, label: 'установщики' }
    ]
      .filter((r) => r.re.test(lowerPrompt))
      .map((r) => r.id);

    let filtered = groups.filter((g) => !rules.includes(g.id));
    if (rules.length) {
      notes.push(`По общему промпту скрыты разделы: ${rules.map((id) => GROUPS[id].title).join(', ')}.`);
    }

    const only = lowerPrompt.match(/(?:^|\s)только\s+(игр|steam|кэш|мусор|модел|ии|установ|медиа|архив|пуст|стар|давн|программ)/);
    if (only) {
      const wanted = new Set();
      if (/игр|steam/.test(only[1])) wanted.add('games');
      if (/кэш/.test(only[1])) wanted.add('cache');
      if (/мусор/.test(only[1])) ['cache', 'dev', 'empty'].forEach((id) => wanted.add(id));
      if (/модел|ии/.test(only[1])) wanted.add('ai');
      if (/установ|архив/.test(only[1])) wanted.add('installers');
      if (/медиа/.test(only[1])) wanted.add('media');
      if (/пуст/.test(only[1])) wanted.add('empty');
      if (/стар|давн/.test(only[1])) wanted.add('old');
      if (/программ/.test(only[1])) wanted.add('apps');
      if (wanted.size) {
        filtered = filtered.filter((g) => wanted.has(g.id));
        notes.push(`По общему промпту показаны только разделы: ${[...wanted].map((id) => GROUPS[id].title).join(', ')}.`);
      }
    }

    if (filtered.length) groups = filtered;
    else notes.push('Общий промпт скрыл все разделы — показываю полный результат.');
  }

  const shownCandidateSize = groups.reduce((s, g) => s + g.items.reduce((x, i) => x + i.size, 0), 0);

  const totalSize = tree.reduce((s, n) => s + n.size, 0);
  const candidateSize = shownCandidateSize;
  const files = tree.reduce((s, n) => s + (n.files || 0), 0);
  const errors = tree.reduce((s, n) => s + (n.errors || 0), 0);

  const gameItems = byGroup.get('games') || [];
  if (gameItems.length && groups.some((g) => g.id === 'games')) {
    notes.push(`Найдено игр/игровых папок: ${gameItems.length}. Steam целиком не предлагается — только конкретные игры.`);
  }
  if (externalGameCount) {
    notes.push(`Игр/репаков вне лаунчеров распознано: ${externalGameCount} — каждая показана одной папкой, без дробления на файлы.`);
  }
  if (repackCount) {
    notes.push(`Папок-репаков: ${repackCount} — показаны целиком.`);
  }
  const devItems = byGroup.get('dev') || [];
  if (devItems.length && groups.some((g) => g.id === 'dev')) {
    notes.push(
      `Сборочного мусора: ${devItems.length} ${pluralRu(devItems.length, 'папка', 'папки', 'папок')}. Только пересоздаваемые артефакты — исходники не тронуты.`
    );
  }
  const appItems = byGroup.get('apps') || [];
  if (appItems.length) {
    notes.push(`Папок с программами: ${appItems.length} — показаны отдельно и не удаляются без вашего выбора.`);
  }
  const otherItems = byGroup.get('other') || [];
  if (otherItems.length) {
    notes.push(`Остальных папок: ${otherItems.length} — показаны, чтобы на диске ничего не пропало.`);
  }
  const oldItemsFound = byGroup.get('old') || [];
  if (oldItemsFound.length) {
    const osNote = osAgeDays
      ? ` Windows установлена ${fmtAge(osAgeDays)} назад, поэтому «старое» = без изменений дольше ${fmtAge(oldDays)}.`
      : ' Возраст Windows определить не удалось, поэтому порог — 1 год.';
    notes.push(
      `Старых файлов и папок: ${oldItemsFound.length}.${osNote} Личные папки, сохранения, медиа, документы и проекты сюда не попадают.`
    );
  }
  if (externalAppCount) {
    notes.push(`Программ вне папок Programs/Tools распознано: ${externalAppCount} — каждая показана целиком.`);
  }
  if (errors) notes.push(`Не удалось прочитать объектов: ${errors} (нужны права администратора?).`);

  onProgress(100, `Готово: ${candidates.length} пунктов, ${fmtBytes(candidateSize)}`);

  return {
    drive,
    root,
    prompt: promptText,
    scannedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt,
    totals: {
      scannedSize: totalSize,
      candidateSize,
      files,
      errors,
      items: candidates.length,
      driveTotal: drive.total || 0,
      driveFree: drive.free || 0,
      driveUsed: drive.used || 0
    },
    groups,
    notes,
    machine: {
      osInstalledAt: osInstalledAt ? new Date(osInstalledAt).toISOString() : null,
      osAgeDays: Math.round(osAgeDays),
      oldThresholdDays: Math.round(oldDays)
    }
  };
}

module.exports = { analyze, GROUPS, SYSTEM_SKIP, DEV_JUNK, fmtBytes };
