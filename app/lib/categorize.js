'use strict';

/**
 * Heuristics that turn raw folders/files into human categories,
 * safety levels and short notes.
 *
 * Categories are intentionally generic (any disk, any OS layout),
 * safety is conservative: anything we are not sure about is "review".
 */

const CATEGORIES = {
  recycle: {
    title: 'Корзина',
    icon: '🗑️',
    desc: 'Удалённые файлы. Правильнее очищать встроенной кнопкой «Очистить корзину».',
    order: 0
  },
  cache: {
    title: 'Кэши и временные файлы',
    icon: '🧹',
    desc: 'Безопасно: программы пересоздадут эти данные.',
    order: 1
  },
  games: {
    title: 'Игры и лаунчеры',
    icon: '🎮',
    desc: 'Переустанавливается через Steam / Epic / лаунчер.',
    order: 2
  },
  ai: {
    title: 'ИИ-модели и датасеты',
    icon: '🧠',
    desc: 'Скачивается заново, но долго и большим трафиком.',
    order: 3
  },
  dev: {
    title: 'Проекты и код',
    icon: '💻',
    desc: 'Твои исходники. Проверяй перед удалением.',
    order: 4
  },
  installers: {
    title: 'Установщики и образы',
    icon: '📦',
    desc: 'ISO / MSI / EXE и образы дисков — обычно скачиваются заново.',
    order: 5
  },
  media: {
    title: 'Медиа',
    icon: '🎬',
    desc: 'Видео, музыка, фото. Личные данные — проверяй.',
    order: 6
  },
  archives: {
    title: 'Архивы и бэкапы',
    icon: '🗜️',
    desc: 'ZIP / RAR / 7Z и резервные копии.',
    order: 7
  },
  system: {
    title: 'Система и служебные папки',
    icon: '⚙️',
    desc: 'Удаление вручную заблокировано. Чистится только системными действиями.',
    order: 8
  },
  empty: {
    title: 'Пустые папки',
    icon: '🕳️',
    desc: 'Содержат 0 байт. Место не освободят, но убирают хлам в структуре. Удалять безопасно.',
    order: 9
  },
  other: {
    title: 'Прочее',
    icon: '📁',
    desc: 'Не удалось классифицировать уверенно.',
    order: 10
  }
};

const AI_EXT = new Set(['.gguf', '.safetensors', '.ckpt', '.pt', '.pth', '.onnx', '.bin', '.ggml']);
const INSTALLER_EXT = new Set(['.iso', '.img', '.msi', '.msix', '.appx', '.exe', '.vhd', '.vhdx', '.wim', '.dmg', '.pkg']);
const MEDIA_EXT = new Set([
  '.mp4', '.mkv', '.avi', '.mov', '.wmv', '.webm', '.flv', '.m4v', '.mpg', '.mpeg',
  '.mp3', '.flac', '.wav', '.aac', '.ogg', '.m4a', '.opus',
  '.jpg', '.jpeg', '.png', '.gif', '.bmp', '.tiff', '.heic', '.raw', '.cr2', '.nef'
]);
const ARCHIVE_EXT = new Set(['.zip', '.rar', '.7z', '.tar', '.gz', '.bz2', '.xz', '.zst', '.iso']);

const GAME_NAMES = new Set([
  'steam', 'steamlibrary', 'steam library', 'steamapps', 'epic games', 'gog games',
  'riot games', 'battle.net', 'origin games', 'ea games', 'ubisoft',
  'ubisoft game launcher', 'games', 'game', 'minecraft', 'fortnite', 'valorant',
  'call of duty', 'gta', 'gta5', 'gta6', 'dota 2', 'dota 2 beta', 'bodycam',
  'baldurs gate 3', "baldur's gate 3", 'counter-strike', 'cs2', 'elden ring'
]);

const AI_NAMES = new Set([
  'models', 'model', 'models_cache', 'ollama', 'huggingface', 'comfyui',
  'stable-diffusion', 'stable-diffusion-webui', 'lmstudio', 'checkpoints',
  'loras', 'vae', 'text_encoders', 'diffusion_models', 'unet', 'clip',
  'embeddings', 'upscale_models'
]);

const CACHE_SEGMENTS = new Set([
  'cache', 'caches', '.cache', 'temp', 'tmp', 'logs', 'log', 'crashdumps',
  'node_modules', '__pycache__', '.npm', '.nuget', 'thumbnails', 'shadercache',
  'deliveryoptimization', 'd3dscache', 'inetcache', 'webcache', 'gpucache',
  'code cache', 'cachestorage'
]);

const SYSTEM_NAMES = new Set([
  'windows', 'program files', 'program files (x86)', 'programdata', 'recovery',
  'perflogs', 'config.msi', 'system volume information', 'boot', 'efi',
  'documents and settings', 'windows.old', 'windows10upgrade'
]);

const SYSTEM_FILES = new Set([
  'pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'dumpstack.log',
  'dumpstack.log.tmp', 'bootmgr', 'bootnxt'
]);

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i).toLowerCase() : '';
}

function lowerSegments(p) {
  return p.toLowerCase().split(/[\\/]+/).filter(Boolean);
}

function segmentsOf(node) {
  // Prefer the path relative to the scan root so that the mount point
  // (e.g. a user's Temp folder) does not influence the category.
  if (typeof node.rel === 'string') return lowerSegments(node.rel);
  return lowerSegments(node.path);
}

function hasSegment(segments, value) {
  return segments.includes(value);
}

/**
 * Classify one tree node (works for top-level and nested).
 * @returns {{category:string, safety:'safe'|'review'|'protected',
 *            suggested:boolean, note:string, flag?:string}}
 */
function classify(node) {
  const name = node.name.toLowerCase();
  const segments = segmentsOf(node);
  const ext = extOf(name);
  const isDir = node.kind === 'dir';

  // --- system ---------------------------------------------------------
  if (SYSTEM_FILES.has(name)) {
    return {
      category: 'system',
      safety: 'protected',
      suggested: false,
      note: 'Системный файл. Удаляется только через настройки Windows (например, «Виртуальная память» или «Спящий режим»).'
    };
  }

  if (name === '$recycle.bin' || hasSegment(segments, '$recycle.bin')) {
    return {
      category: 'recycle',
      safety: 'safe',
      suggested: false,
      note: 'Корзина. Используй кнопку «Очистить корзину», чтобы Windows сделала это правильно.'
    };
  }

  // A directory with literally nothing in it (0 bytes, no errors).
  // Kept as its own category instead of being mixed with real data.
  if (isDir && node.size === 0 && (node.errors || 0) === 0) {
    return {
      category: 'empty',
      safety: 'safe',
      suggested: false,
      note: 'Пустая папка (0 Б). Освободит 0 байт, но уберёт лишнюю структуру.'
    };
  }

  if (name === 'windows.old') {
    return {
      category: 'system',
      safety: 'safe',
      suggested: true,
      note: 'Старая установка Windows. Безопасно удалить через «Очистку диска» (cleanmgr).'
    };
  }

  if (SYSTEM_NAMES.has(name) || hasSegment(segments, 'windows') || hasSegment(segments, 'system volume information')) {
    if (name === 'windows.old') {
      return { category: 'system', safety: 'safe', suggested: true, note: 'Старая установка Windows.' };
    }
    return {
      category: 'system',
      safety: 'protected',
      suggested: false,
      note: 'Системная папка. Удаление вручную заблокировано — это защита от поломки ОС.'
    };
  }

  // --- caches ---------------------------------------------------------
  if (CACHE_SEGMENTS.has(name) || CACHE_SEGMENTS.has(ext) || segments.some((s) => CACHE_SEGMENTS.has(s))) {
    return {
      category: 'cache',
      safety: 'safe',
      suggested: true,
      note: 'Кэш/временные данные: пересоздаются автоматически, удалять безопасно.'
    };
  }

  if (name === 'windows.old') {
    return { category: 'system', safety: 'safe', suggested: true, note: 'Старая установка Windows.' };
  }

  // --- games ----------------------------------------------------------
  if (GAME_NAMES.has(name) || hasSegment(segments, 'steamapps') || segments.includes('steamlibrary')) {
    return {
      category: 'games',
      safety: 'review',
      suggested: false,
      note: 'Игровые данные: удаляй через лаунчер (Steam/Epic), чтобы не остались битые манифесты.'
    };
  }

  // --- AI models ------------------------------------------------------
  if (AI_NAMES.has(name) || AI_EXT.has(ext) || segments.some((s) => AI_NAMES.has(s))) {
    return {
      category: 'ai',
      safety: 'review',
      suggested: false,
      note: 'Модель/датасет: можно скачать заново, но это большой трафик.'
    };
  }

  // --- projects -------------------------------------------------------
  const childNames = new Set((node.children || []).map((c) => c.name.toLowerCase()));
  const looksLikeProject =
    childNames.has('.git') ||
    childNames.has('.github') ||
    childNames.has('src') ||
    ['projects', 'repos', 'projects2', 'workspace', 'dev', 'code', 'github'].includes(name);

  if (looksLikeProject) {
    return {
      category: 'dev',
      safety: 'review',
      suggested: false,
      note: 'Проект с кодом. Удаляй только если точно не нужен.'
    };
  }

  // --- installers / media / archives ----------------------------------
  if (!isDir && INSTALLER_EXT.has(ext)) {
    return {
      category: 'installers',
      safety: 'review',
      suggested: false,
      note: 'Установщик/образ. Обычно можно скачать заново.'
    };
  }

  if (!isDir && MEDIA_EXT.has(ext)) {
    return { category: 'media', safety: 'review', suggested: false, note: 'Медиафайл.' };
  }

  if (!isDir && ARCHIVE_EXT.has(ext)) {
    return { category: 'archives', safety: 'review', suggested: false, note: 'Архив.' };
  }

  if (['video', 'videos', 'movies', 'music', 'photos', 'pictures', 'images', 'media'].includes(name)) {
    return { category: 'media', safety: 'review', suggested: false, note: 'Папка с медиа.' };
  }

  if (['archive', 'archives', 'backup', 'backups'].includes(name)) {
    return { category: 'archives', safety: 'review', suggested: false, note: 'Архив/бэкап.' };
  }

  if (['installers', 'install', 'setup', 'drivers'].includes(name)) {
    return { category: 'installers', safety: 'review', suggested: false, note: 'Установщики/драйверы.' };
  }

  if (name === 'torrent' || name === 'torrents' || name === 'downloads' || name === 'загрузки') {
    return {
      category: 'other',
      safety: 'review',
      suggested: false,
      note: 'Загрузки/раздачи: внутри может быть что угодно, проверь вручную.'
    };
  }

  return {
    category: 'other',
    safety: 'review',
    suggested: false,
    note: isDir ? 'Обычная папка.' : 'Файл.'
  };
}

/**
 * Short flag for nested rows in the UI (no category groups there).
 */
function flagFor(node) {
  const c = classify(node);
  if (c.category === 'cache') return 'cache';
  if (c.category === 'empty') return 'empty';
  if (c.category === 'ai') return 'ai';
  if (c.category === 'dev') return 'dev';
  if (c.category === 'system') return 'system';
  if (c.category === 'games') return 'games';
  return '';
}

function groupTitle(category) {
  return (CATEGORIES[category] || CATEGORIES.other).title;
}

/**
 * Group top-level items into ordered category buckets.
 */
function groupItems(items) {
  const buckets = new Map();
  for (const item of items) {
    const meta = classify(item);
    item.meta = meta;
    if (!buckets.has(meta.category)) buckets.set(meta.category, []);
    buckets.get(meta.category).push(item);
  }

  return [...buckets.entries()]
    .map(([category, list]) => {
      const meta = CATEGORIES[category] || CATEGORIES.other;
      const size = list.reduce((s, i) => s + i.size, 0);
      const safeSize = list.reduce((s, i) => s + (i.meta.safety === 'safe' ? i.size : 0), 0);
      return {
        id: category,
        title: meta.title,
        icon: meta.icon,
        desc: meta.desc,
        order: meta.order,
        size,
        safeSize,
        count: list.length,
        items: list.sort((a, b) => b.size - a.size)
      };
    })
    .sort((a, b) => a.order - b.order);
}

module.exports = {
  CATEGORIES,
  AI_EXT,
  INSTALLER_EXT,
  MEDIA_EXT,
  ARCHIVE_EXT,
  CACHE_SEGMENTS,
  GAME_NAMES,
  AI_NAMES,
  classify,
  flagFor,
  groupTitle,
  groupItems
};
