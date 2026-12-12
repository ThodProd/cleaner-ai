'use strict';

/**
 * Disk scanner.
 *
 * Builds a size-annotated tree (not just top-level folders):
 *   - directories down to `maxDepth`
 *   - large files as individual nodes
 *   - zero-byte entries are kept, not dropped
 *
 * Everything is measured in a single pass. Symlinks/junctions are never
 * followed, so cycles and double counting are impossible.
 */

const fsp = require('fs').promises;
const path = require('path');

const DEFAULT_MAX_DEPTH = 4;
const MAX_CHILDREN_PER_DIR = 400;
const LARGE_FILE_BYTES = 1024 * 1024; // files >= 1 MB become their own node

async function lstatSafe(p) {
  try {
    return await fsp.lstat(p);
  } catch {
    return null;
  }
}

function makeNode(name, fullPath, kind, parent) {
  return {
    name,
    path: fullPath,
    // Path relative to the scan root: categories must not depend on where
    // the disk is mounted (e.g. C:\Users\...\Temp must not turn everything
    // into a cache).
    rel: parent ? (parent.rel ? parent.rel + '\\' + name : name) : name,
    kind,
    size: 0,
    // mtime of the file itself; `newest` is the newest mtime in the subtree,
    // so a folder can be judged by how long ago anything inside changed.
    mtime: 0,
    newest: 0,
    files: 0,
    dirs: 0,
    errors: 0,
    children: [],
    childrenMap: null,
    parent,
    depth: parent ? parent.depth + 1 : 0,
    omitted: 0, // filled after sorting
    omittedSize: 0
  };
}

/**
 * Walk a directory and build a tree.
 *
 * @param {string} root absolute directory
 * @param {{ signal?: {cancelled:boolean}, onProgress?: Function,
 *           maxDepth?: number, largeFileBytes?: number,
 *           onLargeFile?: Function }} opts
 */
async function walkTree(root, opts = {}) {
  const signal = opts.signal;
  const maxDepth = Math.max(1, Math.min(opts.maxDepth || DEFAULT_MAX_DEPTH, 8));
  const minFile = opts.largeFileBytes != null ? opts.largeFileBytes : LARGE_FILE_BYTES;

  const rootNode = makeNode(path.basename(root) || root, root, 'dir', null);
  rootNode.rel = '';
  rootNode.childrenMap = new Map();

  /** @type {{dir:string, node:object}[]} */
  const stack = [{ dir: root, node: rootNode }];

  const check = () => {
    if (signal && signal.cancelled) {
      const err = new Error('Scan cancelled');
      err.code = 'CANCELLED';
      throw err;
    }
  };

  while (stack.length) {
    check();
    const { dir, node } = stack.pop();

    let list;
    try {
      list = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      node.errors++;
      continue;
    }

    for (const d of list) {
      check();
      const full = path.join(dir, d.name);

      if (d.isSymbolicLink()) continue;

      if (d.isDirectory()) {
        node.dirs++;
        // Always descend to measure; create a node only within depth budget.
        if (node.depth < maxDepth) {
          if (!node.childrenMap) node.childrenMap = new Map();
          let child = node.childrenMap.get(d.name);
          if (!child) {
            child = makeNode(d.name, full, 'dir', node);
            node.childrenMap.set(d.name, child);
            node.children.push(child);
          }
          stack.push({ dir: full, node: child });
        } else {
          stack.push({ dir: full, node });
        }
      } else if (d.isFile()) {
        let st = null;
        try {
          st = await fsp.stat(full);
        } catch {
          node.errors++;
          continue;
        }

        // Accumulate size/count up to the root.
        let n = node;
        while (n) {
          n.size += st.size;
          n.files++;
          if (st.mtimeMs > n.newest) n.newest = st.mtimeMs;
          n = n.parent;
        }

        const wanted = st.size >= minFile && node.depth < maxDepth;
        if (wanted) {
          if (!node.childrenMap) node.childrenMap = new Map();
          const child = makeNode(d.name, full, 'file', node);
          child.size = st.size;
          child.files = 1;
          child.mtime = st.mtimeMs;
          child.newest = st.mtimeMs;
          node.childrenMap.set(d.name, child);
          node.children.push(child);
          if (opts.onLargeFile) opts.onLargeFile(child);
        }
      }
    }

    if (opts.onProgress) {
      opts.onProgress({ current: dir, size: rootNode.size, files: rootNode.files, dirs: rootNode.dirs });
    }
  }

  finalize(rootNode, maxDepth);
  return rootNode;
}

/**
 * Sort children by size, cap the list and compute how much was omitted.
 * Recursive post-order so parent numbers are final before children are cut.
 */
function finalize(node, maxDepth) {
  if (!node.children.length) {
    node.childrenMap = null;
    return;
  }

  node.children.sort((a, b) => {
    if (b.size !== a.size) return b.size - a.size;
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  if (node.children.length > MAX_CHILDREN_PER_DIR) {
    const kept = node.children.slice(0, MAX_CHILDREN_PER_DIR);
    const dropped = node.children.slice(MAX_CHILDREN_PER_DIR);
    node.omitted = dropped.length;
    node.omittedSize = dropped.reduce((s, c) => s + c.size, 0);
    node.children = kept;
  }

  for (const child of node.children) {
    if (child.kind === 'dir' && child.depth < maxDepth) finalize(child, maxDepth);
    else child.childrenMap = null;
  }

  node.childrenMap = null;
}

/**
 * Scan every top-level entry of a root (drive root or any folder).
 */
async function scanRoot(root, opts = {}) {
  const resolved = path.resolve(root);
  let entries;
  try {
    entries = await fsp.readdir(resolved, { withFileTypes: true });
  } catch (err) {
    const e = new Error('Не удалось прочитать папку: ' + err.message);
    e.code = 'EROOT';
    throw e;
  }

  const total = entries.length;
  const results = new Array(total);
  const concurrency = Math.max(1, Math.min(opts.concurrency || 3, 8));
  let next = 0;
  let completed = 0;

  const emitProgress = (payload) => {
    if (opts.onProgress) opts.onProgress({ total, completed, ...payload });
  };

  async function worker() {
    while (true) {
      const index = next++;
      if (index >= total) return;
      const d = entries[index];
      const full = path.join(resolved, d.name);

      if (opts.signal && opts.signal.cancelled) {
        const err = new Error('Scan cancelled');
        err.code = 'CANCELLED';
        throw err;
      }

      const st = await lstatSafe(full);
      if (!st) {
        completed++;
        emitProgress({ current: full });
        continue;
      }

      // System directories can be skipped by name (much faster on C:).
      if (st.isDirectory() && opts.skipNames && opts.skipNames.has(d.name.toLowerCase())) {
        const skipped = makeNode(d.name, full, 'dir', null);
        skipped.skipped = true;
        results[index] = skipped;
        completed++;
        if (opts.onItem) opts.onItem(skipped);
        emitProgress({ current: full, node: skipped });
        continue;
      }

      let node;
      if (st.isSymbolicLink()) {
        node = makeNode(d.name, full, 'link', null);
        node.size = 0;
      } else if (st.isDirectory()) {
        try {
          node = await walkTree(full, {
            signal: opts.signal,
            maxDepth: opts.maxDepth,
            largeFileBytes: opts.largeFileBytes,
            onProgress: (p) => emitProgress({ current: p.current })
          });
          node.name = d.name;
          node.path = full;
          node.rel = d.name;
          node.depth = 0;
        } catch (err) {
          if (err.code === 'CANCELLED') throw err;
          node = makeNode(d.name, full, 'dir', null);
          node.errors = 1;
        }
      } else {
        node = makeNode(d.name, full, 'file', null);
        node.size = st.size;
        node.files = 1;
      }

      results[index] = node;
      completed++;
      if (opts.onItem) opts.onItem(node);
      emitProgress({ current: full, node });
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, Math.max(total, 1)) }, () => worker());
  await Promise.all(workers);

  return results.filter(Boolean);
}

/**
 * Expand one directory one level deeper (on-demand UI expansion).
 * Sizes are measured recursively; children are capped just like in a full scan.
 */
async function expandDir(dir, opts = {}) {
  const st = await lstatSafe(dir);
  if (!st) {
    const e = new Error('Путь не найден');
    e.code = 'ENOENT';
    throw e;
  }
  if (!st.isDirectory()) {
    const e = new Error('Это не папка');
    e.code = 'ENOTDIR';
    throw e;
  }

  const parent = makeNode(path.basename(dir) || dir, dir, 'dir', null);
  parent.childrenMap = new Map();

  let list;
  try {
    list = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    const e = new Error('Нет доступа: ' + err.message);
    e.code = 'EACCES';
    throw e;
  }

  const minFile = opts.largeFileBytes != null ? opts.largeFileBytes : LARGE_FILE_BYTES;

  for (const d of list) {
    if (opts.signal && opts.signal.cancelled) {
      const e = new Error('Scan cancelled');
      e.code = 'CANCELLED';
      throw e;
    }
    const full = path.join(dir, d.name);
    if (d.isSymbolicLink()) continue;

    if (d.isDirectory()) {
      try {
        const sub = await walkTree(full, {
          signal: opts.signal,
          maxDepth: 1,
          largeFileBytes: minFile
        });
        sub.name = d.name;
        sub.path = full;
        sub.rel = d.name;
        sub.parent = parent;
        sub.depth = 1;
        parent.children.push(sub);
        parent.size += sub.size;
        parent.files += sub.files;
        parent.dirs += sub.dirs + 1;
      } catch {
        // keep going
      }
    } else if (d.isFile()) {
      let fs_ = null;
      try {
        fs_ = await fsp.stat(full);
      } catch {
        continue;
      }
      parent.files++;
      parent.size += fs_.size;
      if (fs_.size >= minFile) {
        const child = makeNode(d.name, full, 'file', parent);
        child.size = fs_.size;
        child.files = 1;
        child.depth = 1;
        parent.children.push(child);
      }
    }
  }

  finalize(parent, 1);
  return parent.children;
}

async function measurePath(p) {
  const st = await lstatSafe(p);
  if (!st) return { size: 0, files: 0, dirs: 0 };
  if (st.isDirectory()) {
    const r = await walkTree(p, { maxDepth: 1 });
    return { size: r.size, files: r.files, dirs: r.dirs };
  }
  return { size: st.size, files: 1, dirs: 0 };
}

module.exports = {
  scanRoot,
  walkTree,
  expandDir,
  measurePath,
  lstatSafe,
  DEFAULT_MAX_DEPTH,
  LARGE_FILE_BYTES
};
