'use strict';

/* =====================================================================
   CleanerAI UI
   ===================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const state = {
  status: null,
  drive: null,
  scanning: false,
  es: null,
  result: null,
  selection: new Map(), // path -> {path, name, size, note}
  expanded: new Set(),
  notesOpen: new Set(),
  noteOn: new Set(),
  groupNotes: new Map(),
  groupNotesOpen: new Set(),
  groupNoteOn: new Set(),
  childrenCache: new Map(),
  openGroups: new Set(),
  filter: '',
  minSize: 0,
  target: Number(localStorage.getItem('dc-target') || 0) || 0,
  request: null,
  requestPoll: null,
  agent: null,
  deleted: new Set(),
  loadingPath: null
};

/* ------------------------------ utils ------------------------------ */

function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b === 0) return '0 Б';
  if (b < 1024) return `${b} Б`;
  const units = ['КБ', 'МБ', 'ГБ', 'ТБ'];
  let value = b;
  let i = -1;
  do {
    value /= 1024;
    i++;
  } while (value >= 1024 && i < units.length - 1);
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits).replace('.', ',')} ${units[i]}`;
}

const fmtGB = (bytes) => (Number(bytes) / 1073741824).toFixed(1).replace('.', ',');

function bytesTitle(bytes) {
  return `${Number(bytes || 0).toLocaleString('ru-RU')} байт`;
}

async function api(path, options = {}) {
  const opts = { headers: {}, ...options };
  if (opts.body && typeof opts.body !== 'string') opts.body = JSON.stringify(opts.body);
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data;
}

let toastTimer = null;
function toast(message, isError) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', !!isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3400);
}

/* ------------------------------ boot ------------------------------ */

async function refreshStatus(refreshDrives) {
  const data = await api('/api/status' + (refreshDrives ? '?refresh=1' : ''));
  state.status = data;
  if (!state.drive || !data.drives.find((d) => d.letter === state.drive.letter)) {
    state.drive = data.drives[0] || null;
  } else {
    state.drive = data.drives.find((d) => d.letter === state.drive.letter);
  }
  renderAdmin();
  renderDrives();
  renderActions();
}

function renderAdmin() {
  const admin = state.status && state.status.admin;
  const badge = $('#adminBadge');
  badge.textContent = admin ? 'Администратор' : 'Обычные права';
  badge.className = 'badge ' + (admin ? 'ok' : 'warn');
  $('#elevateBtn').classList.toggle('hidden', !!admin);
}

function renderDrives() {
  const el = $('#drives');
  if (!state.drives) state.drives = (state.status && state.status.drives) || [];
  el.innerHTML = state.status.drives
    .map((d) => {
      const active = state.drive && state.drive.letter === d.letter;
      return `<div class="drive ${active ? 'active' : ''}" data-drive="${esc(d.letter)}">
        <div class="drive-head">
          <div class="drive-letter">${esc(d.letter)}:<span>${esc(d.label || '')}</span></div>
          <div class="drive-free"><b>${fmtBytes(d.free)}</b> свободно</div>
        </div>
        <div class="drive-bar"><i style="width:${d.percent || 0}%"></i></div>
        <div class="drive-type">${esc(d.type || '')} · ${fmtBytes(d.total)}</div>
      </div>`;
    })
    .join('');
}

/* ------------------------------ agent ------------------------------ */

async function pollAgent() {
  try {
    state.agent = await api('/api/agent/status');
  } catch {
    state.agent = { alive: false };
  }
  renderAgent();
}

function renderAgent() {
  const a = state.agent || { alive: false };
  const panel = $('#agentPanel');
  const title = $('#agentTitle');
  const msg = $('#agentMsg');
  panel.classList.remove('working', 'needs', 'error');

  if (!a.alive) {
    title.textContent = 'Агент не запущен';
    msg.textContent = 'Запусти агента — он примет заявку и удалит выбранное.';
    $('#agentStartBtn').classList.remove('hidden');
    $('#agentAdminBtn').classList.remove('hidden');
    return;
  }

  $('#agentStartBtn').classList.add('hidden');
  $('#agentAdminBtn').classList.toggle('hidden', !!(state.status && state.status.admin));

  title.textContent = a.admin ? 'Агент (администратор)' : 'Агент';
  if (a.state === 'working') {
    panel.classList.add('working');
    msg.textContent = a.message || 'Выполняю заявку…';
  } else if (a.state === 'needs_agent') {
    panel.classList.add('needs');
    msg.textContent = a.message || 'Нужны уточнения от ИИ-агента';
  } else if (a.state === 'error') {
    panel.classList.add('error');
    msg.textContent = a.message || 'Ошибка агента';
  } else if (a.state === 'done') {
    msg.textContent = a.message || 'Готово';
  } else {
    msg.textContent = a.message || 'Жду вашего выбора для удаления';
  }
}

async function startAgent(elevated) {
  try {
    await api('/api/agent/start', { method: 'POST', body: { elevated } });
    toast(elevated ? 'Запускаю агента от администратора — подтверди UAC' : 'Агент запущен');
    setTimeout(pollAgent, 800);
    setTimeout(pollAgent, 2500);
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------ actions ------------------------------ */

function renderActions() {
  const actions = (state.status && state.status.actions) || [];
  const admin = state.status && state.status.admin;
  $('#actions').innerHTML = actions
    .map((a) => {
      const locked = a.admin && !admin;
      return `<div class="action">
        <b>${esc(a.title)} ${a.admin ? '<span class="tag t-warn">админ</span>' : ''}</b>
        <span>${esc(a.desc)}</span>
        <button class="small ${a.danger === 'medium' ? 'ghost' : ''}" data-action="${esc(a.id)}" ${locked ? 'title="Нужны права администратора"' : ''}>Выполнить</button>
      </div>`;
    })
    .join('');
}

async function runAction(id) {
  try {
    const res = await api('/api/system/' + encodeURIComponent(id), {
      method: 'POST',
      body: { drive: state.drive ? state.drive.letter : null }
    });
    toast((res.message || 'Готово') + (res.freedBytes ? ` · освобождено ${fmtBytes(res.freedBytes)}` : ''));
    await refreshStatus(true);
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------ scan ------------------------------ */

function closeScan() {
  if (state.es) {
    state.es.close();
    state.es = null;
  }
  state.scanning = false;
  $('#scanbar').classList.add('hidden');
}

function scan() {
  if (!state.drive) return toast('Сначала выбери диск', true);
  closeScan();

  state.scanning = true;
  state.result = null;
  state.selection.clear();
  state.expanded.clear();
  state.notesOpen.clear();
  state.noteOn.clear();
  state.groupNotes.clear();
  state.groupNotesOpen.clear();
  state.groupNoteOn.clear();
  state.childrenCache.clear();
  state.openGroups.clear();
  state.deleted.clear();
  state.request = null;
  renderRequest();
  renderGroups();
  $('#emptyState').classList.add('hidden');
  $('#scanbar').classList.remove('hidden');
  $('#scanCurrent').textContent = '';
  $('#scanTitle').textContent = `Сканирование ${state.drive.letter}: …`;
  $('#scanBar').style.width = '0%';
  $('#statusLine').textContent = '';
  updateBottom();

  const params = new URLSearchParams({
    drive: state.drive.letter,
    depth: $('#depth').value,
    includeSystem: $('#includeSystem').checked ? '1' : '0'
  });

  const es = new EventSource('/api/scan?' + params.toString());
  state.es = es;

  es.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    if (msg.type === 'start') {
      $('#scanTitle').textContent = `Сканирование ${msg.drive.letter}: (${msg.options.depth} ур.)`;
    } else if (msg.type === 'progress') {
      const pct = msg.total ? Math.round((msg.completed / msg.total) * 100) : 0;
      $('#scanBar').style.width = pct + '%';
      $('#scanTitle').textContent = `Сканирование: ${msg.completed} из ${msg.total} объектов (${pct}%)`;
      if (msg.current) $('#scanCurrent').textContent = msg.current;
    } else if (msg.type === 'done') {
      state.result = msg.result;
      closeScan();
      finishScan();
    } else if (msg.type === 'cancelled') {
      closeScan();
      $('#statusLine').textContent = 'Сканирование отменено';
    } else if (msg.type === 'error') {
      closeScan();
      toast(msg.message || 'Ошибка сканирования', true);
    }
  };

  es.onerror = () => {
    if (state.scanning) {
      closeScan();
      toast('Соединение со сканером потеряно', true);
    }
  };
}

function finishScan() {
  const r = state.result;
  if (!r) return;

  r.groups.forEach((g) => {
    if (g.id !== 'system') state.openGroups.add(g.id);
    // Show subpoints for small directories by default.
    g.items.forEach((item) => {
      if (item.children && item.children.length && item.children.length <= 12) {
        state.expanded.add(item.path);
      }
    });
  });

  const secs = (r.durationMs / 1000).toFixed(1).replace('.', ',');
  $('#statusLine').textContent =
    `Просканировано ${fmtBytes(r.totals.size)} · ${r.totals.items} объектов верхнего уровня · ` +
    `${r.totals.files.toLocaleString('ru-RU')} файлов · ${secs} с` +
    (r.totals.skipped ? ` · системных пропущено: ${r.totals.skipped}` : '') +
    (r.totals.errors ? ` · ошибок доступа: ${r.totals.errors}` : '');

  renderGroups();
  updateBottom();
}

/* ------------------------------ tree rendering ------------------------------ */

function matchesFilter(item) {
  if (state.minSize && item.size < state.minSize) return false;
  if (!state.filter) return true;
  const q = state.filter.toLowerCase();
  const self = (item.name + ' ' + item.path).toLowerCase().includes(q);
  if (self) return true;
  return (item.children || []).some((c) => (c.name + ' ' + c.path).toLowerCase().includes(q));
}

function childrenOf(node) {
  if (node.children && node.children.length) return node.children;
  return state.childrenCache.get(node.path) || [];
}

function isUnderSelected(path) {
  const p = path.toLowerCase();
  for (const key of state.selection.keys()) {
    const k = key.toLowerCase();
    if (p !== k && (p.startsWith(k + '\\') || p.startsWith(k + '/'))) return true;
  }
  return false;
}

function findNode(path) {
  if (!state.result) return null;
  const walk = (nodes) => {
    for (const n of nodes) {
      if (n.path === path) return n;
      const found = walk(n.children || []);
      if (found) return found;
    }
    return null;
  };
  for (const g of state.result.groups) {
    const n = walk(g.items);
    if (n) return n;
  }
  return null;
}

function findGroupId(path) {
  if (!state.result) return null;
  const target = path.toLowerCase();
  const contains = (node) => {
    const p = node.path.toLowerCase();
    if (p === target) return true;
    if (!target.startsWith(p + '\\')) return false;
    return (node.children || []).some(contains);
  };
  for (const g of state.result.groups) {
    if (g.items.some(contains)) return g.id;
  }
  return null;
}

function groupNoteFor(groupId) {
  return (state.groupNotes.get(groupId) || '').trim();
}

function effectiveNote(entry) {
  return (entry.note || '').trim() || groupNoteFor(entry.groupId);
}

function tagsFor(node, groupId) {
  const tags = [];
  if (node.skipped) tags.push(['t-dim', 'пропущено']);
  if (node.meta) {
    if (node.meta.safety === 'safe') tags.push(['t-safe', 'безопасно']);
    if (node.meta.safety === 'protected') tags.push(['t-sys', 'защищено']);
    if (node.meta.suggested && node.meta.safety !== 'safe') tags.push(['t-safe', 'рекомендуется']);
  }
  if (groupId === 'empty') tags.push(['t-empty', 'пусто']);
  if (node.errors > 0) tags.push(['t-warn', `нет доступа: ${node.errors}`]);
  if (node.kind === 'link') tags.push(['t-dim', 'ссылка']);
  if (!node.meta && node.flag) {
    const map = { cache: ['t-safe', 'кэш'], ai: ['t-media', 'ИИ'], dev: ['t-warn', 'код'], games: ['t-media', 'игра'], system: ['t-sys', 'система'], empty: ['t-empty', 'пусто'] };
    if (map[node.flag]) tags.push(map[node.flag]);
  }
  return tags.map(([cls, label]) => `<span class="tag ${cls}">${esc(label)}</span>`).join('');
}

function rowHTML(node, depth, groupId) {
  const selected = state.selection.has(node.path);
  const nested = !selected && isUnderSelected(node.path);
  const protectedItem = !!(node.meta && node.meta.safety === 'protected');
  const disabled = protectedItem || node.skipped || nested;
  const open = state.expanded.has(node.path);
  const kids = childrenOf(node);
  const expandable = kids.length > 0 || (node.kind === 'dir' && node.size > 0 && !node.skipped);

  const classes = ['row'];
  if (selected) classes.push('selected');
  if (nested) classes.push('nested');
  if (protectedItem) classes.push('protected');
  if (state.deleted.has(node.path)) classes.push('deleted');
  if (open) classes.push('open');

  const selectedEntry = state.selection.get(node.path);
  const itemNote = selectedEntry ? (selectedEntry.note || '').trim() : '';
  const inherited = selectedEntry && !itemNote ? groupNoteFor(selectedEntry.groupId) : '';
  const noteTag = itemNote
    ? '<span class="tag t-warn">✎ объяснение</span>'
    : inherited
      ? '<span class="tag t-warn">✎ раздел подписан</span>'
      : '';

  return `<div class="${classes.join(' ')}" data-path="${esc(node.path)}" style="--depth:${depth}">
    <button class="row-chev" data-expand="${esc(node.path)}" title="${expandable ? 'Развернуть' : ''}">
      ${expandable ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M9 6l6 6-6 6"/></svg>' : ''}
    </button>
    <input class="row-check" type="checkbox" data-check="${esc(node.path)}"
      ${selected ? 'checked' : ''} ${disabled ? 'disabled' : ''}
      title="${protectedItem ? 'Защищённый системный путь' : node.skipped ? 'Не сканировалось' : nested ? 'Уже внутри выбранной папки' : ''}">
    <div class="row-main">
      <div class="row-name">${esc(node.name)}${tagsFor(node, groupId)}${noteTag}</div>
      <div class="row-path">${esc(node.path)}</div>
    </div>
    <div class="row-size" title="${bytesTitle(node.size)}">${fmtBytes(node.size)}</div>
    <button class="row-note-btn ${state.notesOpen.has(node.path) ? 'active' : ''}" data-note="${esc(node.path)}"
      title="Подписать объяснение: что именно удалить, а что оставить">✎</button>
  </div>`;
}

function noteEditorHTML(node, depth) {
  const sel = state.selection.get(node.path);
  const value = sel ? sel.note : '';
  const enabled = state.noteOn.has(node.path) || !!value.trim();
  return `<div class="note-editor" data-note-editor="${esc(node.path)}" style="--depth:${depth}">
    <label class="check note-toggle">
      <input type="checkbox" data-note-enabled="${esc(node.path)}" ${enabled ? 'checked' : ''}>
      Подписать объяснение для агента
    </label>
    <textarea data-note-input="${esc(node.path)}" ${enabled ? '' : 'disabled'} placeholder="Например: удалить только node_modules и build; исходники не трогать">${esc(value)}</textarea>
    <div class="hint">С объяснением заявку выполняет ИИ-агент: он не удалит папку целиком, а разберётся, что именно можно убрать, а что пересоздастся само.</div>
  </div>`;
}

function renderNode(node, depth, groupId) {
  let html = rowHTML(node, depth, groupId);
  if (state.expanded.has(node.path)) {
    const kids = childrenOf(node);
    if (kids.length) {
      html += kids.map((c) => renderNode(c, depth + 1, groupId)).join('');
    } else if (state.loadingPath === node.path) {
      html += `<div class="row" style="--depth:${depth + 1}"><div class="row-main muted">Загрузка подпапок…</div></div>`;
    }
  }
  if (state.notesOpen.has(node.path) && state.selection.has(node.path)) {
    html += noteEditorHTML(node, depth);
  }
  return html;
}

function groupNoteEditorHTML(group) {
  const note = state.groupNotes.get(group.id) || '';
  const enabled = state.groupNoteOn.has(group.id) || !!note.trim();
  return `<div class="group-note-editor" data-group-note-editor="${esc(group.id)}">
    <label class="check note-toggle">
      <input type="checkbox" data-group-note-enabled="${esc(group.id)}" ${enabled ? 'checked' : ''}>
      Подписать объяснение для всего раздела
    </label>
    <textarea data-group-note-input="${esc(group.id)}" ${enabled ? '' : 'disabled'}
      placeholder="Например: в этом разделе удаляй только кэш и сборочный мусор; исходники и конфиги не трогать">${esc(note)}</textarea>
    <div class="hint">Подпись раздела применится ко всем выбранным пунктам, у которых нет своего объяснения. Такой заявкой занимается ИИ-агент.</div>
  </div>`;
}

function renderGroups() {
  const root = $('#groups');
  if (!state.result) {
    root.innerHTML = '';
    $('#emptyState').classList.remove('hidden');
    return;
  }
  $('#emptyState').classList.add('hidden');

  const parts = [];
  for (const g of state.result.groups) {
    const items = g.items.filter(matchesFilter);
    if (!items.length) continue;
    const open = state.openGroups.has(g.id);
    const shownSize = items.reduce((s, i) => s + i.size, 0);
    const allSelected = items.length > 0 && items.every((i) => state.selection.has(i.path));
    const sectionNote = groupNoteFor(g.id);
    const sectionTag = sectionNote ? '<span class="tag t-warn">✎ раздел подписан</span>' : '';
    parts.push(`<section class="group ${open ? 'open' : ''}" data-group="${esc(g.id)}">
      <div class="group-head" data-group-head="${esc(g.id)}">
        <span class="group-chev">▶</span>
        <span class="group-ico">${g.icon}</span>
        <span class="group-title"><b>${esc(g.title)}${sectionTag}</b><span>${esc(g.desc)}</span></span>
        <span class="group-size">${fmtBytes(shownSize)}<small>${items.length} поз.</small></span>
        <button class="group-note-btn ${state.groupNotesOpen.has(g.id) ? 'active' : ''}" data-group-note="${esc(g.id)}"
          title="Подписать объяснение для всего раздела">✎</button>
        <span class="group-check"><input type="checkbox" data-group-check="${esc(g.id)}" ${allSelected ? 'checked' : ''} ${items.some((i) => !(i.meta && i.meta.safety === 'protected') && !i.skipped) ? '' : 'disabled'}></span>
      </div>
      ${open && state.groupNotesOpen.has(g.id) ? groupNoteEditorHTML(g) : ''}
      <div class="group-body">${open ? items.map((i) => renderNode(i, 0, g.id)).join('') : ''}</div>
    </section>`);
  }

  root.innerHTML = parts.join('');
  updateGroupChecks();
  updateBottom();
}

function updateGroupChecks() {
  if (!state.result) return;
  for (const g of state.result.groups) {
    const box = document.querySelector(`input[data-group-check="${CSS.escape(g.id)}"]`);
    if (!box) continue;
    const items = g.items.filter(matchesFilter);
    const selectable = items.filter((i) => !(i.meta && i.meta.safety === 'protected') && !i.skipped);
    const checked = selectable.filter((i) => state.selection.has(i.path)).length;
    box.checked = selectable.length > 0 && checked === selectable.length;
    box.indeterminate = checked > 0 && checked < selectable.length;
  }
}

/* ------------------------------ selection ------------------------------ */

function setSelection(path, on) {
  if (on) {
    if (isUnderSelected(path)) {
      toast('Эта папка уже внутри выбранной — отдельно не нужно', true);
      return;
    }
    for (const key of [...state.selection.keys()]) {
      if (key !== path && key.toLowerCase().startsWith(path.toLowerCase() + '\\')) {
        state.selection.delete(key);
        state.notesOpen.delete(key);
        state.noteOn.delete(key);
      }
    }
    const node = findNode(path);
    const groupId = findGroupId(path);
    state.selection.set(path, {
      path,
      name: node ? node.name : path.split('\\').pop(),
      size: node ? node.size : 0,
      groupId,
      note: (state.selection.get(path) || {}).note || groupNoteFor(groupId)
    });
  } else {
    state.selection.delete(path);
  }
  updateBottom();
  renderGroups();
}

function updateBottom() {
  const items = [...state.selection.values()];
  const total = items.reduce((s, i) => s + (i.size || 0), 0);
  $('#selSize').textContent = fmtBytes(total);
  $('#selCount').textContent = `${items.length} поз.`;
  $('#deleteBtn').disabled = items.length === 0;

  const target = state.target || 0;
  const targetBytes = target * 1073741824;
  const bar = $('#targetBar');
  const txt = $('#targetText');
  if (targetBytes > 0) {
    bar.style.width = Math.min(100, (total / targetBytes) * 100) + '%';
    if (total >= targetBytes) {
      txt.textContent = `Цель достигнута ✓ · свободно станет ${fmtBytes(((state.drive && state.drive.free) || 0) + total)}`;
    } else {
      txt.textContent = `${fmtGB(total)} из ${target} ГБ · свободно станет ${fmtBytes(((state.drive && state.drive.free) || 0) + total)}`;
    }
  } else {
    bar.style.width = '0%';
    txt.textContent = state.drive ? `Свободно на ${state.drive.letter}: ${fmtBytes(state.drive.free)}` : '';
  }
  $('#bottomBar').classList.toggle('hidden', !state.result && state.selection.size === 0);
}

/* ------------------------------ request panel ------------------------------ */

function renderRequest() {
  $$('.request-panel').forEach((el) => el.remove());
  if (!state.request) return;
  const r = state.request;
  const labels = {
    pending: 'ожидает агента',
    working: 'агент удаляет',
    done: 'готово',
    failed: 'ошибка',
    needs_agent: 'нужен ИИ-агент'
  };
  const panel = document.createElement('div');
  panel.className = 'request-panel';
  panel.innerHTML = `<div class="rp-head">
      <b>Заявка #${esc(r.id)}</b>
      <span class="rp-status ${esc(r.status)}">${labels[r.status] || esc(r.status)}</span>
      <span class="muted">${r.totalCount} поз. · ${fmtBytes(r.totalSize)}</span>
    </div>
    <div class="rp-body" id="rpBody"></div>
    <div class="rp-actions">
      <button class="small" id="copyRequestBtn">Скопировать для агента</button>
      <button class="small ghost" id="refreshRequestBtn">Обновить</button>
    </div>`;
  const viewport = $('#viewport');
  viewport.insertBefore(panel, $('#groups'));

  const body = $('#rpBody');
  if (r.status === 'pending') body.textContent = 'Заявка создана, агент вот-вот её заберёт…';
  else if (r.status === 'working') body.textContent = 'Агент удаляет выбранное. Не закрывай окно.';
  else if (r.status === 'done') body.textContent = `Удалено ${r.result ? r.result.deleted : '?'} · освобождено ${fmtBytes(r.result ? r.result.freedBytes : 0)}`;
  else if (r.status === 'needs_agent') body.textContent = `Есть уточнения — автоматическое удаление остановлено. Скажи агенту: «выполни заявку ${r.id}».`;
  else body.textContent = r.error || 'Агент не смог выполнить заявку.';

  $('#refreshRequestBtn').onclick = () => pollRequest(r.id, true);
  $('#copyRequestBtn').onclick = () => copyText(requestForAgent(r), 'Заявка скопирована — вставь в чат агенту');
}

async function copyText(text, okMessage) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    toast(okMessage);
  }
}

function requestForAgent(r) {
  const lines = [
    `Заявка CleanerAI #${r.id}`,
    `Режим: ${r.mode === 'permanent' ? 'удалить навсегда' : 'в корзину'}`,
    `Позиций: ${r.totalCount}, суммарно ${fmtBytes(r.totalSize)}`,
    `Статус: ${r.status}`,
    ''
  ];
  if (r.note) lines.push('Общий комментарий: ' + r.note, '');
  lines.push('Элементы:');
  (state.requestItems || []).forEach((it) => {
    lines.push(`- ${it.path} (${fmtBytes(it.size)})`);
    if (it.note) lines.push(`  уточнение: ${it.note}`);
  });
  return lines.join('\n');
}

async function pollRequest(id, force) {
  try {
    const res = await api('/api/agent/requests/' + encodeURIComponent(id));
    const req = res.request;
    const prev = state.request ? state.request.status : null;
    state.request = req;
    renderRequest();
    if (req.status !== prev && (req.status === 'done' || req.status === 'failed' || req.status === 'needs_agent')) {
      clearInterval(state.requestPoll);
      state.requestPoll = null;
      if (req.status === 'done') {
        toast(`Агент удалил ${req.result.deleted} поз. · освобождено ${fmtBytes(req.result.freedBytes)}`);
        (state.requestItems || []).forEach((it) => {
          state.deleted.add(it.path);
          state.selection.delete(it.path);
          state.notesOpen.delete(it.path);
          state.noteOn.delete(it.path);
        });
        renderGroups();
        updateBottom();
        refreshStatus(true).catch(() => {});
      } else if (req.status === 'needs_agent') {
        toast('Заявка с уточнениями ждёт ИИ-агента');
      } else {
        toast('Агент не смог выполнить заявку', true);
      }
      loadHistory();
    }
  } catch (err) {
    if (force) toast(err.message, true);
  }
}

/* ------------------------------ delete modal ------------------------------ */

function openDeleteModal() {
  const items = [...state.selection.values()].map((i) => ({ ...i, note: effectiveNote(i) }));
  if (!items.length) return;
  const total = items.reduce((s, i) => s + i.size, 0);
  const hasNotes = items.some((i) => i.note && i.note.trim());

  const modal = document.createElement('div');
  modal.className = 'modal-back';
  modal.innerHTML = `<div class="modal">
    <div class="modal-head">
      <h2>Передать агенту на удаление?</h2>
      <button class="close-x" data-close>×</button>
    </div>
    <div class="modal-body">
      <div class="info-box">
        Агент получит список и удалит выбранное. ${hasNotes ? 'К заявке приложены уточнения — агент разберётся, что удалять, а что оставить.' : 'Уточнения можно добавить к каждому пункту.'}
      </div>
      <div class="sum-list">
        ${items.map((i) => `<div class="sum-item">
          <span class="p">${esc(i.path)}${i.note ? `<div class="sum-note">✎ ${esc(i.note)}</div>` : ''}</span>
          <span class="s">${fmtBytes(i.size)}</span>
        </div>`).join('')}
      </div>
      <div class="mode-row">
        <label><input type="radio" name="mode" value="recycle" checked> В корзину (можно восстановить)</label>
        <label><input type="radio" name="mode" value="permanent"> Удалить навсегда</label>
      </div>
      <label class="confirm-label">Комментарий для агента (необязательно)
        <textarea class="comment" id="modalComment" placeholder="Например: в проектах удаляй только сборочный мусор, исходники не трогай"></textarea>
      </label>
      <label class="confirm-label">Напиши <b>УДАЛИТЬ</b>, чтобы подтвердить
        <input id="confirmInput" autocomplete="off" placeholder="УДАЛИТЬ">
      </label>
      <div class="warn-box">Итого: ${items.length} поз. · ${fmtBytes(total)}. Действие необратимо, если выбран режим «навсегда».</div>
    </div>
    <div class="modal-foot">
      <button data-close>Отмена</button>
      <button class="danger" id="confirmGo" disabled>Передать агенту</button>
    </div>
  </div>`;

  document.getElementById('modalRoot').appendChild(modal);

  const close = () => modal.remove();
  modal.addEventListener('click', (e) => {
    if (e.target === modal || e.target.closest('[data-close]')) close();
  });

  const input = modal.querySelector('#confirmInput');
  const go = modal.querySelector('#confirmGo');
  const validate = () => {
    go.disabled = input.value.trim().toUpperCase() !== 'УДАЛИТЬ';
  };
  input.addEventListener('input', validate);
  input.focus();

  go.addEventListener('click', async () => {
    if (go.disabled) return;
    go.disabled = true;
    go.textContent = 'Передаю…';
    try {
      const mode = modal.querySelector('input[name=mode]:checked').value;
      const note = modal.querySelector('#modalComment').value.trim();
      const res = await api('/api/agent/request', {
        method: 'POST',
        body: {
          confirm: 'DELETE',
          drive: state.drive.letter,
          driveRoot: state.drive.root,
          mode,
          note,
          items
        }
      });
      state.requestItems = items;
      state.request = res.request;
      close();
      renderRequest();
      if (res.blocked && res.blocked.length) {
        toast(`Защищено путей: ${res.blocked.length}`, true);
      }
      toast(res.agentStarted ? 'Заявка передана — агент запущен' : 'Заявка передана агенту');
      clearInterval(state.requestPoll);
      state.requestPoll = setInterval(() => pollRequest(res.request.id), 1500);
      pollRequest(res.request.id);
      pollAgent();
    } catch (err) {
      toast(err.message, true);
      go.disabled = false;
      go.textContent = 'Передать агенту';
    }
  });
}

function openConfirm({ title, body, confirmText, onConfirm }) {
  const modal = document.createElement('div');
  modal.className = 'modal-back';
  modal.innerHTML = `<div class="modal" style="max-width:520px">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="close-x" data-close>×</button></div>
    <div class="modal-body"><div class="info-box">${body}</div></div>
    <div class="modal-foot">
      <button data-close>Отмена</button>
      <button class="danger" id="simpleGo">${esc(confirmText || 'Выполнить')}</button>
    </div>
  </div>`;
  document.getElementById('modalRoot').appendChild(modal);
  const close = () => modal.remove();
  modal.addEventListener('click', (e) => {
    if (e.target === modal || e.target.closest('[data-close]')) close();
  });
  modal.querySelector('#simpleGo').addEventListener('click', () => {
    close();
    onConfirm();
  });
}

/* ------------------------------ history ------------------------------ */

async function loadHistory() {
  try {
    const res = await api('/api/history?limit=15');
    $('#history').innerHTML = res.requests.length
      ? res.requests
          .map(
            (r) => `<div class="history-item">
        <div class="h-head">
          <b>#${esc(r.id)}</b>
          <span class="h-status ${esc(r.status)}">${esc(r.status)}</span>
          <span class="muted">${r.totalCount} поз. · ${fmtBytes(r.totalSize)}</span>
          ${r.result && r.result.freedBytes ? `<span class="muted">освобождено ${fmtBytes(r.result.freedBytes)}</span>` : ''}
        </div>
        <div class="h-paths">${(r.items || []).slice(0, 4).map((i) => esc(i.path)).join('<br>')}${(r.items || []).length > 4 ? '<br>…' : ''}</div>
      </div>`
          )
          .join('')
      : '<div class="muted">Пока пусто</div>';
  } catch {
    /* ignore */
  }
}

/* ------------------------------ events ------------------------------ */

function toggleExpand(path) {
  if (state.expanded.has(path)) {
    state.expanded.delete(path);
    renderGroups();
    return;
  }
  state.expanded.add(path);
  const node = findNode(path);
  if (node && childrenOf(node).length === 0 && node.kind === 'dir' && !node.skipped) {
    state.loadingPath = path;
    renderGroups();
    api('/api/expand?drive=' + encodeURIComponent(state.drive.letter) + '&path=' + encodeURIComponent(path))
      .then((res) => {
        state.childrenCache.set(path, res.children);
        node.children = res.children;
      })
      .catch((err) => toast(err.message, true))
      .finally(() => {
        state.loadingPath = null;
        renderGroups();
      });
  } else {
    renderGroups();
  }
}

function bindEvents() {
  $('#scanBtn').addEventListener('click', scan);
  $('#cancelScanBtn').addEventListener('click', async () => {
    try {
      await fetch('/api/scan/cancel', { method: 'POST' });
    } catch {
      /* ignore */
    }
  });
  $('#agentStartBtn').addEventListener('click', () => startAgent(false));
  $('#agentAdminBtn').addEventListener('click', () => startAgent(true));

  $('#drives').addEventListener('click', (e) => {
    const card = e.target.closest('.drive');
    if (!card) return;
    const letter = card.dataset.drive;
    state.drive = state.status.drives.find((d) => d.letter === letter) || state.drive;
    renderDrives();
  });
  $('#drives').addEventListener('dblclick', (e) => {
    if (e.target.closest('.drive')) scan();
  });

  $('#search').addEventListener('input', (e) => {
    state.filter = e.target.value.trim();
    renderGroups();
  });
  $('#minSize').addEventListener('change', (e) => {
    state.minSize = Number(e.target.value);
    renderGroups();
  });

  $('#presets').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (!btn) return;
    const kind = btn.dataset.preset;
    state.selection.clear();
    state.notesOpen.clear();
    state.noteOn.clear();
    if (state.result && kind !== 'clear') {
      for (const g of state.result.groups) {
        const sectionNote = groupNoteFor(g.id);
        for (const item of g.items) {
          if (item.skipped || (item.meta && item.meta.safety === 'protected')) continue;
          if (kind === 'safe' && item.meta && item.meta.safety === 'safe') {
            state.selection.set(item.path, { path: item.path, name: item.name, size: item.size, groupId: g.id, note: sectionNote });
          } else if (kind === 'big' && item.size >= 1073741824) {
            state.selection.set(item.path, { path: item.path, name: item.name, size: item.size, groupId: g.id, note: sectionNote });
          } else if (kind === 'empty' && g.id === 'empty') {
            state.selection.set(item.path, { path: item.path, name: item.name, size: item.size, groupId: g.id, note: sectionNote });
          }
        }
      }
    }
    updateBottom();
    renderGroups();
  });

  $('#target').addEventListener('input', (e) => {
    state.target = Math.max(0, Number(e.target.value) || 0);
    localStorage.setItem('dc-target', String(state.target));
    updateBottom();
  });
  $('#deleteBtn').addEventListener('click', openDeleteModal);

  $('#elevateBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/elevate', { method: 'POST', body: {} });
      if (res.already) {
        toast('Уже запущено от администратора');
        return refreshStatus(true);
      }
      if (res.ok && res.port) {
        toast('Перезапускаю с правами администратора…');
        setTimeout(() => {
          location.href = `http://127.0.0.1:${res.port}/`;
        }, 1200);
      } else {
        toast(res.error || 'Не удалось получить права', true);
      }
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#groups').addEventListener('click', (e) => {
    const gNoteBtn = e.target.closest('[data-group-note]');
    if (gNoteBtn) {
      const id = gNoteBtn.dataset.groupNote;
      if (state.groupNotesOpen.has(id)) {
        state.groupNotesOpen.delete(id);
      } else {
        state.groupNotesOpen.add(id);
        state.groupNoteOn.add(id);
      }
      renderGroups();
      const ta = document.querySelector(`[data-group-note-input="${CSS.escape(id)}"]`);
      if (ta) ta.focus();
      return;
    }
    const head = e.target.closest('[data-group-head]');
    if (head && !e.target.closest('input')) {
      const id = head.dataset.groupHead;
      if (state.openGroups.has(id)) state.openGroups.delete(id);
      else state.openGroups.add(id);
      renderGroups();
      return;
    }
    const expand = e.target.closest('[data-expand]');
    if (expand) {
      e.preventDefault();
      toggleExpand(expand.dataset.expand);
      return;
    }
    const noteBtn = e.target.closest('[data-note]');
    if (noteBtn) {
      const p = noteBtn.dataset.note;
      if (state.notesOpen.has(p)) state.notesOpen.delete(p);
      else {
        state.notesOpen.add(p);
        state.noteOn.add(p);
        if (!state.selection.has(p)) setSelection(p, true);
      }
      renderGroups();
      const ta = document.querySelector(`[data-note-input="${CSS.escape(p)}"]`);
      if (ta) ta.focus();
    }
  });

  $('#groups').addEventListener('change', (e) => {
    const groupNoteToggle = e.target.closest('input[data-group-note-enabled]');
    if (groupNoteToggle) {
      const id = groupNoteToggle.dataset.groupNoteEnabled;
      if (groupNoteToggle.checked) {
        state.groupNoteOn.add(id);
        const ta = document.querySelector(`[data-group-note-input="${CSS.escape(id)}"]`);
        if (ta) ta.focus();
      } else {
        state.groupNoteOn.delete(id);
        const old = state.groupNotes.get(id) || '';
        state.groupNotes.delete(id);
        for (const sel of state.selection.values()) {
          if (sel.groupId === id && (sel.note || '') === old) sel.note = '';
        }
      }
      renderGroups();
      return;
    }
    const noteToggle = e.target.closest('input[data-note-enabled]');
    if (noteToggle) {
      const p = noteToggle.dataset.noteEnabled;
      if (noteToggle.checked) {
        state.noteOn.add(p);
        const ta = document.querySelector(`[data-note-input="${CSS.escape(p)}"]`);
        if (ta) ta.focus();
      } else {
        state.noteOn.delete(p);
        const sel = state.selection.get(p);
        if (sel) sel.note = '';
      }
      renderGroups();
      return;
    }
    const cb = e.target.closest('input[data-check]');
    if (cb) {
      setSelection(cb.dataset.check, cb.checked);
      return;
    }
    const gc = e.target.closest('input[data-group-check]');
    if (gc) {
      const group = state.result.groups.find((g) => g.id === gc.dataset.groupCheck);
      if (!group) return;
      const items = group.items.filter(matchesFilter).filter((i) => !(i.meta && i.meta.safety === 'protected') && !i.skipped);
      const sectionNote = groupNoteFor(group.id);
      if (gc.checked) {
        for (const item of items) {
          if (!isUnderSelected(item.path)) {
            const existing = state.selection.get(item.path) || {};
            state.selection.set(item.path, {
              path: item.path,
              name: item.name,
              size: item.size,
              groupId: group.id,
              note: (existing.note || '').trim() || sectionNote
            });
          }
        }
      } else {
        for (const item of items) state.selection.delete(item.path);
      }
      updateBottom();
      renderGroups();
    }
  });

  $('#groups').addEventListener('input', (e) => {
    const gta = e.target.closest('textarea[data-group-note-input]');
    if (gta) {
      const id = gta.dataset.groupNoteInput;
      const old = state.groupNotes.get(id) || '';
      const value = gta.value;
      state.groupNotes.set(id, value);
      for (const sel of state.selection.values()) {
        if (sel.groupId !== id) continue;
        if (!(sel.note || '').trim() || sel.note === old) sel.note = value;
      }
      return;
    }
    const ta = e.target.closest('textarea[data-note-input]');
    if (!ta) return;
    const p = ta.dataset.noteInput;
    const sel = state.selection.get(p);
    if (sel) sel.note = ta.value;
  });

  $('#actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.dataset.action;
    const action = (state.status.actions || []).find((a) => a.id === id);
    openConfirm({
      title: action ? action.title : 'Выполнить действие',
      body: (action ? esc(action.desc) : '') + (action && action.admin && state.status && !state.status.admin ? '<br><br>Потребуются права администратора.' : ''),
      confirmText: 'Выполнить',
      onConfirm: () => runAction(id)
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $$('.modal-back').forEach((m) => m.remove());
  });
}

/* ------------------------------ init ------------------------------ */

async function init() {
  bindEvents();
  $('#target').value = state.target || '';
  try {
    await refreshStatus(true);
  } catch (err) {
    toast('Не удалось подключиться к серверу: ' + err.message, true);
  }
  pollAgent();
  setInterval(pollAgent, 2500);
  loadHistory();
  updateBottom();
  renderGroups();
}

init();
