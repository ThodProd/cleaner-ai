'use strict';

/* =====================================================================
   CleanerAI UI — a visual layer over the agent.
   The browser only creates tasks and renders what the agent returns.
   ===================================================================== */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const DEFAULT_APPLY_PROMPT = 'Удалить выделенное';
const DEFAULT_SCAN_PROMPT = 'Необходимо почистить диск от мусора';

const state = {
  status: null,
  drives: [],
  drive: null,
  result: null,
  selection: new Map(), // path -> { path, name, size, group, note }
  groupPrompts: new Map(), // groupId -> text
  promptOpen: new Set(),
  groupPromptOpen: new Set(),
  openGroups: new Set(),
  stopped: false,
  expanded: new Set(),
  removed: new Map(), // path -> 'удалено' | 'перемещено'
  filter: '',
  globalPrompt: localStorage.getItem('cleaner-ai-prompt') || DEFAULT_SCAN_PROMPT,
  applyPrompt: localStorage.getItem('cleaner-ai-apply-prompt') || DEFAULT_APPLY_PROMPT,
  agent: null,
  task: null, // active or last task shown in the agent panel
  poll: null,
  handoff: null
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

function bytesTitle(bytes) {
  return `${Number(bytes || 0).toLocaleString('ru-RU')} байт`;
}

/** Возраст файла так, как его читает человек: 12 дн., 7 мес., 2,4 г. */
function fmtAge(days) {
  const d = Math.max(0, Number(days) || 0);
  if (d < 1) return 'сегодня';
  if (d < 45) return `${Math.round(d)} дн`;
  if (d < 365) return `${Math.round(d / 30)} мес`;
  const years = d / 365;
  return `${years.toFixed(years >= 10 ? 0 : 1).replace('.', ',')} г`;
}

function fmtTime(iso) {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

function plural(n, one, few, many) {
  const abs = Math.abs(Number(n) || 0) % 100;
  const last = abs % 10;
  if (abs > 10 && abs < 20) return many;
  if (last === 1) return one;
  if (last >= 2 && last <= 4) return few;
  return many;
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

async function openPath(target) {
  try {
    const res = await api('/api/open', { method: 'POST', body: { path: target } });
    toast(res.message || 'Открыто в проводнике');
  } catch (err) {
    toast(err.message, true);
  }
}

let toastTimer = null;
function toast(message, isError) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', !!isError);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3800);
}

const isFinal = (status) => ['done', 'failed', 'needs_agent', 'cancelled'].includes(status);
const isRunning = (status) => status === 'pending' || status === 'working';

/* ------------------------------ status ------------------------------ */

async function refreshStatus(refreshDrives) {
  const data = await api('/api/status' + (refreshDrives ? '?refresh=1' : ''));
  state.status = data;
  state.drives = data.drives || [];
  const keep = state.drive && state.drives.find((d) => d.letter === state.drive.letter);
  state.drive = keep || state.drives[0] || null;
  renderAdmin();
  renderDrives();
  renderHero();
  renderActions();
}

function renderAdmin() {
  const admin = !!(state.status && state.status.admin);
  const badge = $('#adminBadge');
  badge.textContent = admin ? 'Администратор' : 'Обычные права';
  badge.className = 'badge ' + (admin ? 'ok' : 'warn');
  $('#elevateBtn').classList.toggle('hidden', admin);
}

function renderDrives() {
  $('#drives').innerHTML = state.drives
    .map((d) => {
      const active = state.drive && state.drive.letter === d.letter;
      return `<div class="drive ${active ? 'active' : ''}" data-drive="${esc(d.letter)}" title="Клик — выбрать, двойной клик — сканировать">
        <div class="drive-head">
          <div class="drive-letter">${esc(d.letter)}:<span>${esc(d.label || '')}</span></div>
          <div class="drive-free"><b>${fmtBytes(d.free)}</b> свободно</div>
        </div>
        <div class="drive-bar"><i style="width:${d.percent || 0}%"></i></div>
        <div class="drive-type">${esc(d.type || '')} · ${fmtBytes(d.total)} всего</div>
      </div>`;
    })
    .join('');
}

function renderHero() {
  const d = state.drive;
  $('#heroDrive').textContent = d ? `${d.letter}:` : '—';
  $('#heroFree').textContent = d ? `свободно ${fmtBytes(d.free)} из ${fmtBytes(d.total)}` : 'Выберите диск выше';
  const running = state.task && isRunning(state.task.status);
  $('#scanBtn').disabled = !d || !!running;
  $('#scanBtn').querySelector('span:last-child').textContent = running ? 'Агент работает…' : 'Сканировать диск';
  $('#scanBtn').querySelector('.scan-ico').textContent = running ? '⏳' : '🔍';
}

/* ------------------------------ agent ------------------------------ */

async function pollAgent() {
  if (state.stopped) return;
  try {
    state.agent = await api('/api/agent/status');
  } catch {
    state.agent = { alive: false };
  }
  if (!state.task || isFinal(state.task.status)) renderAgent();
}

function renderAgent() {
  const panel = $('#agentPanel');
  const title = $('#agentTitle');
  const stateLabel = $('#agentState');
  const msg = $('#agentMsg');
  const wrap = $('#agentProgressWrap');
  const bar = $('#agentProgress');
  panel.classList.remove('working', 'needs', 'error', 'done');

  const task = state.task;
  if (task && isRunning(task.status)) {
    panel.classList.add('working');
    title.textContent = task.type === 'scan' ? 'Агент сканирует диск' : 'Агент выполняет задачу';
    stateLabel.textContent = task.status === 'pending' ? 'в очереди' : 'работает';
    msg.textContent = (task.progress && task.progress.message) || 'Готовится…';
    wrap.classList.remove('hidden');
    bar.style.width = Math.max(2, Number(task.progress && task.progress.percent) || 2) + '%';
    $('#cancelTaskBtn').classList.remove('hidden');
    $('#agentStartBtn').classList.add('hidden');
    $('#agentAdminBtn').classList.add('hidden');
    renderHero();
    return;
  }

  $('#cancelTaskBtn').classList.add('hidden');
  wrap.classList.add('hidden');

  if (task && isFinal(task.status)) {
    const map = {
      done: ['готово', ''],
      failed: ['ошибка', 'error'],
      needs_agent: ['нужен ИИ-агент', 'needs'],
      cancelled: ['отменено', '']
    };
    const [label, cls] = map[task.status] || [task.status, ''];
    if (cls) panel.classList.add(cls);
    title.textContent = task.type === 'scan' ? 'Агент просканировал диск' : 'Агент выполнил задачу';
    stateLabel.textContent = label;
    msg.textContent = (task.error ? task.error + ' · ' : '') + ((task.progress && task.progress.message) || '');
    renderHero();
    return;
  }

  const a = state.agent || { alive: false };
  if (state.status && state.status.elevating) {
    panel.classList.add('working');
    title.textContent = 'Запускаю от администратора';
    stateLabel.textContent = 'UAC';
    msg.textContent = 'Подтвердите запрос Windows — приложение перезапустится с полными правами.';
    $('#agentStartBtn').classList.add('hidden');
    $('#agentAdminBtn').classList.add('hidden');
    renderHero();
    return;
  }
  if (!a.alive) {
    panel.classList.add('error');
    title.textContent = 'Агент не запущен';
    stateLabel.textContent = 'офлайн';
    msg.textContent = 'Запустите агента — он примет задачу и выполнит её.';
    $('#agentStartBtn').classList.remove('hidden');
    $('#agentAdminBtn').classList.remove('hidden');
    renderHero();
    return;
  }

  title.textContent = a.admin ? 'Агент (администратор)' : 'Агент';
  stateLabel.textContent = a.state === 'working' ? 'работает' : a.state === 'error' ? 'ошибка' : 'ждёт';
  if (a.state === 'working') panel.classList.add('working');
  if (a.state === 'error') panel.classList.add('error');
  if (a.state === 'needs_agent') panel.classList.add('needs');
  msg.textContent = a.message || 'Жду вашего выбора — выберите диск и нажмите «Сканировать»';
  $('#agentStartBtn').classList.add('hidden');
  $('#agentAdminBtn').classList.toggle('hidden', !!a.admin);
  renderHero();
}

async function startAgent(elevated) {
  try {
    await api('/api/agent/start', { method: 'POST', body: { elevated } });
    toast(elevated ? 'Запускаю агента от администратора — подтвердите UAC' : 'Агент запущен');
    setTimeout(pollAgent, 800);
    setTimeout(pollAgent, 2500);
  } catch (err) {
    toast(err.message, true);
  }
}

async function stopApp() {
  if (state.stopped) return;
  const ok = window.confirm(
    'Остановить агента и закрыть сервер CleanerAI?\n\nТекущие задачи будут отменены. Это окно можно будет закрыть.'
  );
  if (!ok) return;

  state.stopped = true;
  stopTaskPoll();
  const btn = $('#stopBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏻ Останавливаю…';
  }
  try {
    await api('/api/shutdown', { method: 'POST', body: {} });
  } catch {
    /* the server may already be down */
  }
  $('#agentPanel').classList.remove('working', 'needs', 'done');
  $('#agentPanel').classList.add('error');
  $('#agentTitle').textContent = 'Приложение остановлено';
  $('#agentState').textContent = 'остановлено';
  $('#agentMsg').textContent = 'Агент и сервер закрыты. Это окно можно закрыть.';
  if (btn) btn.textContent = '⏻ Остановлено';
  toast('CleanerAI остановлен — окно можно закрыть');
}

/* ------------------------------ tasks ------------------------------ */

function stopTaskPoll() {
  if (state.poll) clearInterval(state.poll);
  state.poll = null;
}

function watchTask(id) {
  stopTaskPoll();
  state.poll = setInterval(() => pollTask(id), 700);
  pollTask(id);
}

async function pollTask(id) {
  let task;
  try {
    const res = await api('/api/tasks/' + encodeURIComponent(id));
    task = res.task;
  } catch (err) {
    stopTaskPoll();
    toast('Не удалось получить задачу: ' + err.message, true);
    return;
  }

  const prev = state.task ? state.task.status : null;
  state.task = task;
  renderAgent();

  if (isFinal(task.status)) {
    stopTaskPoll();
    if (prev !== task.status) onTaskFinished(task);
  }
}

function onTaskFinished(task) {
  if (task.type === 'scan') {
    if (task.status === 'done' && task.result) {
      applyScan(task.result);
    } else if (task.status === 'cancelled') {
      $('#statusLine').textContent = 'Сканирование отменено агентом';
      renderGroups();
    } else {
      toast(task.error || 'Агент не смог просканировать диск', true);
      renderGroups();
    }
  } else {
    if (task.status === 'done') {
      applyExecute(task);
    } else if (task.status === 'needs_agent') {
      showHandoff(task);
      toast('Задача с промптом ждёт ИИ-агента');
    } else if (task.status === 'cancelled') {
      toast('Задача отменена');
    } else {
      toast(task.error || 'Агент не смог выполнить задачу', true);
    }
  }
  loadHistory();
  refreshStatus(true).catch(() => {});
}

function applyScan(result) {
  state.result = result;
  state.selection.clear();
  state.promptOpen.clear();
  state.groupPrompts.clear();
  state.groupPromptOpen.clear();
  state.expanded.clear();
  state.removed.clear();

  state.openGroups.clear();

  const totals = result.totals || {};
  const secs = ((result.durationMs || 0) / 1000).toFixed(1).replace('.', ',');
  $('#statusLine').textContent =
    `Агент просканировал ${fmtBytes(totals.scannedSize || 0)} · нашёл ${totals.items || 0} ${plural(totals.items || 0, 'пункт', 'пункта', 'пунктов')} ` +
    `в ${(result.groups || []).length} разделах · кандидатов на ${fmtBytes(totals.candidateSize || 0)} · ${secs} с` +
    (totals.errors ? ` · ошибок доступа: ${totals.errors}` : '');
  $('#resultSummary').textContent =
    `${fmtBytes(totals.candidateSize || 0)} можно освободить · ${totals.items || 0} ${plural(totals.items || 0, 'пункт', 'пункта', 'пунктов')} · выберите нужное`;
  renderNotes(result);
  renderGroups();
  updateBottom();
  $('#resultsToolbar').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function applyExecute(task) {
  const result = task.result || {};
  const action = task.payload && task.payload.action;
  const items = (task.payload && task.payload.items) || [];

  if (action === 'move') {
    items.forEach((i) => state.removed.set(i.path, 'перемещено'));
    toast(result.error ? result.error : `Перемещено ${result.moved || 0} пунктов в ${result.target || ''}`, !!result.error);
  } else {
    items.forEach((i) => {
      const r = (result.results || []).find((x) => x.path === i.path);
      if (!r || r.ok) state.removed.set(i.path, 'удалено');
    });
    toast(
      `Удалено ${result.deleted || 0} пунктов · освобождено ${fmtBytes(result.freedBytes || 0)}`,
      !!result.failed
    );
  }

  state.selection.clear();
  state.promptOpen.clear();
  renderGroups();
  updateBottom();
}

/* ------------------------------ scan ------------------------------ */

async function scan() {
  if (!state.drive) return toast('Сначала выберите диск', true);
  if (state.task && isRunning(state.task.status)) return toast('Агент уже занят', true);

  $('#scanBtn').disabled = true;
  $('#emptyState').classList.add('hidden');
  $('#statusLine').textContent = 'Передаю задачу агенту…';
  $('#resultSummary').textContent = `Агент сканирует ${state.drive.letter}: …`;
  const notesBox = $('#resultNotes');
  if (notesBox) {
    notesBox.innerHTML = '';
    notesBox.classList.add('hidden');
  }

  try {
    const res = await api('/api/tasks', {
      method: 'POST',
      body: {
        type: 'scan',
        payload: {
          drive: state.drive,
          prompt: state.globalPrompt.trim()
        }
      }
    });
    state.task = res.task;
    state.result = null;
    state.selection.clear();
    state.removed.clear();
    $('#groups').innerHTML = '';
    $('#handoff').classList.add('hidden');
    renderAgent();
    renderGroups();
    updateBottom();
    watchTask(res.task.id);
  } catch (err) {
    toast(err.message, true);
    $('#statusLine').textContent = '';
    renderHero();
  }
}

async function cancelTask() {
  if (!state.task || !isRunning(state.task.status)) return;
  try {
    await api('/api/tasks/' + encodeURIComponent(state.task.id) + '/cancel', { method: 'POST' });
    toast('Отмена запрошена');
  } catch (err) {
    toast(err.message, true);
  }
}

/* ------------------------------ rendering ------------------------------ */

function matchesFilter(item) {
  if (!state.filter) return true;
  const q = state.filter.toLowerCase();
  if ((item.name + ' ' + item.path).toLowerCase().includes(q)) return true;
  return (item.children || []).some((c) => (c.name + ' ' + c.path).toLowerCase().includes(q));
}

function tagFor(item) {
  const tags = [];
  if (item.safety === 'safe') tags.push('<span class="tag t-safe">безопасно</span>');
  if (item.safety === 'protected') tags.push('<span class="tag t-sys">защищено</span>');
  if (item.badge) tags.push(`<span class="tag t-dim">${esc(item.badge)}</span>`);
  if (item.hasSaves) tags.push('<span class="tag t-save" title="Внутри есть папка сохранений">💾 сохранения</span>');
  if (item.ageDays != null) {
    const when = item.lastModified ? ` · ${new Date(item.lastModified).toLocaleDateString('ru-RU')}` : '';
    tags.push(`<span class="tag t-old" title="Последнее изменение${esc(when)}">🕰️ не менялся ${fmtAge(item.ageDays)}</span>`);
  }
  if (item.group === 'empty') tags.push('<span class="tag t-empty">пусто</span>');
  return tags.join('');
}

function findItem(path) {
  if (!state.result) return null;
  const walk = (nodes) => {
    for (const n of nodes || []) {
      if (n.path === path) return n;
      const found = walk(n.children);
      if (found) return found;
    }
    return null;
  };
  for (const g of state.result.groups || []) {
    const found = walk(g.items);
    if (found) return found;
  }
  return null;
}

function isUnderSelected(path) {
  const p = path.toLowerCase();
  for (const key of state.selection.keys()) {
    const k = key.toLowerCase();
    if (p !== k && (p.startsWith(k + '\\') || p.startsWith(k + '/'))) return true;
  }
  return false;
}

function groupPrompt(groupId) {
  return (state.groupPrompts.get(groupId) || '').trim();
}

function isDefaultApplyPrompt(text) {
  const value = String(text || '').trim().toLowerCase();
  return !value || value === DEFAULT_APPLY_PROMPT.toLowerCase();
}

function effectiveNote(sel) {
  return (sel.note || '').trim() || groupPrompt(sel.group);
}

function childRows(children, depth) {
  return (children || [])
    .map((c) => {
      const icon = c.kind === 'dir' ? '📁' : '📄';
      const inner = c.children && c.children.length ? childRows(c.children, depth + 1) : '';
      return `<div class="child" style="--depth:${depth}">
        <span class="child-name">${icon} ${esc(c.name)}</span>
        <span class="child-size" title="${bytesTitle(c.size)}">${fmtBytes(c.size)}</span>
      </div>${inner}`;
    })
    .join('');
}

function rowHTML(item, depth, groupId) {
  const selected = state.selection.has(item.path);
  const entry = state.selection.get(item.path);
  const nested = !selected && isUnderSelected(item.path);
  const protectedItem = item.safety === 'protected';
  const disabled = protectedItem || nested;
  const removed = state.removed.get(item.path);
  const open = state.expanded.has(item.path);
  const prompt = entry ? (entry.note || '').trim() : '';
  const inherited = !prompt && selected ? groupPrompt(groupId) : '';
  const openEditor = state.promptOpen.has(item.path);
  const kids = item.children || [];

  const classes = ['row'];
  if (selected) classes.push('selected');
  if (nested) classes.push('nested');
  if (protectedItem) classes.push('protected');
  if (removed) classes.push('removed');
  if (open) classes.push('open');

  return `<div class="${classes.join(' ')}" data-path="${esc(item.path)}" style="--depth:${depth}">
    <button class="row-chev" data-expand="${esc(item.path)}" title="${kids.length ? 'Показать содержимое' : ''}">
      ${kids.length ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><path d="M9 6l6 6-6 6"/></svg>' : ''}
    </button>
    <input class="row-check" type="checkbox" data-check="${esc(item.path)}"
      ${selected ? 'checked' : ''} ${disabled ? 'disabled' : ''}
      title="${protectedItem ? 'Защищённый системный путь' : nested ? 'Уже внутри выбранной папки' : ''}">
    <div class="row-main">
      <div class="row-name">${esc(item.name)}${tagFor(item)}${removed ? `<span class="tag t-ok">${esc(removed)}</span>` : ''}</div>
      <div class="row-path">${esc(item.path)}</div>
      <div class="row-prompt-text ${prompt ? '' : 'hidden'}" data-prompt-text="${esc(item.path)}">${prompt ? '✎ ' + esc(prompt) : ''}</div>
      ${inherited && !prompt ? '<div class="row-prompt-text inherited">✎ промпт раздела: ' + esc(inherited) + '</div>' : ''}
    </div>
    <div class="row-size" title="${bytesTitle(item.size)}">${fmtBytes(item.size)}</div>
    <button class="open-btn" data-open="${esc(item.path)}" title="Открыть в проводнике" aria-label="Открыть в проводнике">📂</button>
    <button class="prompt-btn ${prompt ? 'has' : ''}" data-prompt="${esc(item.path)}"
      title="Промпт к этому пункту: что именно сделать">${prompt ? '✎ промпт' : '+ промпт'}</button>
  </div>
  ${open && kids.length ? `<div class="children">${childRows(kids, depth + 1)}</div>` : ''}
  ${openEditor && selected ? `<div class="prompt-editor" style="--depth:${depth}">
      <label>Промпт для агента по этому пункту</label>
      <textarea data-note-input="${esc(item.path)}" rows="2" placeholder="Например: удалить только эту игру; сохранения и настройки не трогать">${esc(prompt)}</textarea>
      <div class="hint">Промпт уйдёт агенту вместе с выбранным пунктом. Если в нём есть особые условия, агент не будет действовать вслепую.</div>
      <button class="small ghost" data-prompt-close="${esc(item.path)}">Готово</button>
    </div>` : ''}`;
}

function groupPromptEditorHTML(group) {
  const value = state.groupPrompts.get(group.id) || '';
  return `<div class="group-prompt-editor" data-group-prompt-editor="${esc(group.id)}">
    <label>Промпт для всего раздела «${esc(group.title)}»</label>
    <textarea data-group-prompt-input="${esc(group.id)}" rows="2"
      placeholder="Например: удалить только недокачанные игры; сохранения и настройки не трогать">${esc(value)}</textarea>
    <div class="hint">Применится ко всем выбранным пунктам раздела, у которых нет своего промпта.</div>
  </div>`;
}

function renderNotes(result) {
  const box = $('#resultNotes');
  if (!box) return;
  const machine = (result && result.machine) || {};
  const lines = [];
  if (machine.osAgeDays) {
    lines.push(
      `<div class="note-machine">🖥 Windows установлена ${fmtAge(machine.osAgeDays)} назад — «старым» считаю то, что не менялось дольше ${fmtAge(machine.oldThresholdDays)}.</div>`
    );
  }
  for (const note of (result && result.notes) || []) lines.push(`<div>${esc(note)}</div>`);
  if (!lines.length) {
    box.innerHTML = '';
    box.classList.add('hidden');
    return;
  }
  box.innerHTML = lines.join('');
  box.classList.remove('hidden');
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
  for (const g of state.result.groups || []) {
    const items = (g.items || []).filter(matchesFilter);
    if (!items.length) continue;
    const open = state.openGroups.has(g.id);
    const note = state.groupPrompts.get(g.id) || '';
    const editorOpen = state.groupPromptOpen.has(g.id) || !!note;
    const shownSize = items.reduce((s, i) => s + (i.size || 0), 0);
    const selectable = items.filter((i) => i.safety !== 'protected');
    const checked = selectable.filter((i) => state.selection.has(i.path)).length;
    const allChecked = selectable.length > 0 && checked === selectable.length;

    parts.push(`<section class="group ${open ? 'open' : ''}" data-group="${esc(g.id)}">
      <div class="group-head" data-group-head="${esc(g.id)}">
        <span class="group-chev">▶</span>
        <span class="group-ico">${g.icon || '📁'}</span>
        <span class="group-title"><b>${esc(g.title)} ${note ? '<span class="tag t-prompt">✎ промпт раздела</span>' : ''}</b><span>${esc(g.desc)}</span></span>
        <span class="group-size">${fmtBytes(shownSize)}<small>${items.length} поз.</small></span>
        <button class="prompt-btn ${note ? 'has' : ''}" data-group-prompt="${esc(g.id)}" title="Промпт ко всему разделу">${note ? '✎ раздел' : '+ промпт'}</button>
        <span class="group-check"><input type="checkbox" data-group-check="${esc(g.id)}"
          ${allChecked ? 'checked' : ''} ${selectable.length ? '' : 'disabled'}></span>
      </div>
      ${editorOpen ? groupPromptEditorHTML(g) : ''}
      <div class="group-body">${open ? items.map((i) => rowHTML(i, 0, g.id)).join('') : ''}</div>
    </section>`);
  }

  root.innerHTML = parts.join('');
  updateGroupChecks();
  updateBottom();
}

function updateGroupChecks() {
  if (!state.result) return;
  for (const g of state.result.groups || []) {
    const box = document.querySelector(`input[data-group-check="${CSS.escape(g.id)}"]`);
    if (!box) continue;
    const items = (g.items || []).filter(matchesFilter).filter((i) => i.safety !== 'protected');
    const checked = items.filter((i) => state.selection.has(i.path)).length;
    box.checked = items.length > 0 && checked === items.length;
    box.indeterminate = checked > 0 && checked < items.length;
  }
}

/* ------------------------------ selection ------------------------------ */

function setSelection(path, on) {
  if (on) {
    if (isUnderSelected(path)) {
      toast('Этот путь уже внутри выбранной папки', true);
      return;
    }
    for (const key of [...state.selection.keys()]) {
      const k = key.toLowerCase();
      if (k !== path.toLowerCase() && (k.startsWith(path.toLowerCase() + '\\') || k.startsWith(path.toLowerCase() + '/'))) {
        state.selection.delete(key);
        state.promptOpen.delete(key);
      }
    }
    const item = findItem(path);
    if (!item) return;
    state.selection.set(path, {
      path,
      name: item.name,
      size: item.size,
      group: item.group,
      note: (state.selection.get(path) || {}).note || ''
    });
  } else {
    state.selection.delete(path);
    state.promptOpen.delete(path);
  }
  updateBottom();
  renderGroups();
}

function updateBottom() {
  const items = [...state.selection.values()];
  const total = items.reduce((s, i) => s + (i.size || 0), 0);
  $('#selSize').textContent = fmtBytes(total);
  $('#selCount').textContent = `${items.length} ${plural(items.length, 'пункт', 'пункта', 'пунктов')}`;

  const ownPrompts = items.filter((i) => (i.note || '').trim()).length;
  const groups = new Set(items.map((i) => i.group).filter((id) => groupPrompt(id)));
  const taskPrompt = state.applyPrompt.trim();
  const defaultPrompt = isDefaultApplyPrompt(taskPrompt);
  const bits = [];
  if (ownPrompts) bits.push(`промптов к пунктам: ${ownPrompts} (важнее общего)`);
  if (groups.size) bits.push(`разделов с промптом: ${groups.size} (важнее общего)`);
  if (!defaultPrompt) bits.push('своя задача из промпта');
  $('#selPrompts').textContent = bits.length
    ? bits.join(' · ')
    : items.length
      ? 'по умолчанию — удалить выбранное'
      : '';

  const running = state.task && isRunning(state.task.status);
  const disabled = !items.length || running;
  const hasPrompts = !defaultPrompt || items.some((i) => (i.note || '').trim() || groupPrompt(i.group));
  const apply = $('#applyBtn');
  apply.disabled = disabled;
  apply.className = hasPrompts ? 'primary' : 'danger';
  apply.title = !defaultPrompt
    ? 'Агент выполнит задачу из промпта, а не удалит выбранное'
    : hasPrompts
      ? 'Агент прочитает промпты и выполнит написанное'
      : 'Промптов нет — агент удалит выбранное';

  $('#bottomBar').classList.toggle('hidden', !state.result && !items.length);
}

/* ------------------------------ apply modal ------------------------------ */

function openApplyModal() {
  const items = [...state.selection.values()].map((i) => {
    const full = findItem(i.path) || {};
    return { ...i, hasSaves: full.hasSaves, saves: full.saves, ageDays: full.ageDays, note: effectiveNote(i) };
  });
  if (!items.length) return;
  const total = items.reduce((s, i) => s + i.size, 0);
  const taskPrompt = state.applyPrompt.trim();
  const defaultPrompt = isDefaultApplyPrompt(taskPrompt);
  const itemPrompts = items.some((i) => (i.note || '').trim());
  const hasPrompts = !defaultPrompt || itemPrompts;

  const title = itemPrompts
    ? 'Применить: у пунктов свой промпт?'
    : !defaultPrompt
      ? 'Выполнить задачу из промпта?'
      : 'Удалить выбранное?';
  const info = itemPrompts && defaultPrompt
    ? 'У выбранных пунктов есть свои промпты — они важнее общего. По каждому такому пункту агент выполнит написанное; остальные пункты будут удалены.'
    : itemPrompts
      ? 'Промпты пунктов важнее общего. Для пунктов со своим промптом агент выполнит именно его, для остальных — общий промпт.'
      : !defaultPrompt
        ? 'Агент прочитает промпт и выполнит написанное: объединит папки, переместит или удалит только лишнее. Выбранное не будет удалено вслепую.'
        : 'Промпт по умолчанию — «Удалить выделенное». Агент удалит выбранные пункты, по умолчанию в корзину.';
  const confirmLabel = 'Применить';

  const saveItems = items.filter((i) => i.hasSaves && (i.saves || []).length);
  const savesWarning = saveItems.length
    ? `<div class="warn-box save-warn">💾 <b>В выбранных пунктах есть сохранения.</b><br>${saveItems
        .map((i) => `${esc(i.path)} → ${(i.saves || []).map((s) => esc(s.split(/[\\/]/).pop())).join(', ')}`)
        .join('<br>')}<br>Без своего промпта они будут удалены вместе с папкой. Напишите у пункта «сохранения сохранить», если они нужны.</div>`
    : '';

  const extra = hasPrompts
    ? `${!defaultPrompt ? `<div class="handoff-prompt">${esc(taskPrompt)}</div>` : ''}
       <div class="warn-box">${itemPrompts ? 'Промпт пункта важнее общего. ' : ''}Агент выполнит написанное, а не удалит вслепую. Если нужен ИИ-агент, откроется блок передачи задачи.</div>`
    : `<div class="mode-row">
        <label><input type="radio" name="mode" value="recycle" checked> В корзину (можно восстановить)</label>
        <label><input type="radio" name="mode" value="permanent"> Удалить навсегда</label>
      </div>`;

  const modal = document.createElement('div');
  modal.className = 'modal-back';
  modal.innerHTML = `<div class="modal">
    <div class="modal-head">
      <h2>${title}</h2>
      <button class="close-x" data-close>×</button>
    </div>
    <div class="modal-body">
      <div class="info-box">${info}</div>
      <div class="sum-list">
        ${items.map((i) => `<div class="sum-item">
          <span class="p">${esc(i.path)}${i.note ? `<div class="sum-note">✎ ${esc(i.note)}</div>` : ''}</span>
          <span class="s">${fmtBytes(i.size)}</span>
        </div>`).join('')}
      </div>
      ${extra}
      ${savesWarning}
      <label class="confirm-label">Напишите <b>УДАЛИТЬ</b>, чтобы подтвердить
        <input id="confirmInput" autocomplete="off" placeholder="УДАЛИТЬ">
      </label>
      <div class="warn-box">Итого: ${items.length} поз. · ${fmtBytes(total)}. Действие выполняет агент.</div>
    </div>
    <div class="modal-foot">
      <button data-close>Отмена</button>
      <button class="${hasPrompts ? 'primary' : 'danger'}" id="confirmGo" disabled>${confirmLabel}</button>
    </div>
  </div>`;

  $('#modalRoot').appendChild(modal);

  const close = () => modal.remove();
  modal.addEventListener('click', (e) => {
    if (e.target === modal || e.target.closest('[data-close]')) close();
  });

  const input = modal.querySelector('#confirmInput');
  const go = modal.querySelector('#confirmGo');
  input.addEventListener('input', () => {
    go.disabled = input.value.trim().toUpperCase() !== 'УДАЛИТЬ';
  });
  input.focus();

  go.addEventListener('click', async () => {
    if (go.disabled) return;
    const mode = hasPrompts ? 'recycle' : modal.querySelector('input[name=mode]:checked').value;

    go.disabled = true;
    go.textContent = 'Передаю…';
    try {
      const res = await api('/api/tasks', {
        method: 'POST',
        body: {
          type: 'execute',
          confirm: 'DELETE',
          payload: {
            action: hasPrompts ? 'custom' : 'delete',
            mode,
            prompt: defaultPrompt
              ? itemPrompts
                ? DEFAULT_APPLY_PROMPT
                : ''
              : taskPrompt,
            drive: state.drive,
            driveRoot: state.drive ? state.drive.root : undefined,
            items
          }
        }
      });
      close();
      state.task = res.task;
      state.handoff = null;
      $('#handoff').classList.add('hidden');
      renderAgent();
      updateBottom();
      toast(res.worker && res.worker.started ? 'Задача передана — агент запущен' : 'Задача передана агенту');
      if (res.blocked && res.blocked.length) toast(`Защищено путей: ${res.blocked.length}`, true);
      watchTask(res.task.id);
    } catch (err) {
      toast(err.message, true);
      go.disabled = false;
      go.textContent = confirmLabel;
    }
  });
}

/* ------------------------------ handoff ------------------------------ */

function taskText(task) {
  const p = task.payload || {};
  const itemNotes = (p.items || []).filter((i) => (i.note || '').trim());
  const rest = (p.items || []).filter((i) => !(i.note || '').trim());
  const lines = [`Задача CleanerAI #${task.id}`, `Тип: ${task.type === 'scan' ? 'сканирование' : 'выполнение'}`];
  lines.push(
    '',
    'Правило приоритета: промпт пункта важнее общего промпта.',
    'Если у пункта есть свой промпт, выполни его — даже если общий промпт говорит удалить.'
  );
  if (p.action) lines.push(`Действие: ${p.action}`);
  if (itemNotes.length) {
    lines.push('', 'Пункты с промптом (высший приоритет):');
    itemNotes.forEach((i) => {
      lines.push(`- ${i.path} (${fmtBytes(i.size)})`);
      lines.push(`  ПРОМПТ ПУНКТА: ${i.note}`);
    });
  }
  if (rest.length) {
    lines.push('', 'Пункты без своего промпта:');
    rest.forEach((i) => lines.push(`- ${i.path} (${fmtBytes(i.size)})`));
  }
  lines.push('', 'Общий промпт: ' + (p.prompt || 'удалить выделенное (по умолчанию)'));
  lines.push('', 'Прочитай AGENTS.md, выполни задачу и закрой её через POST /api/tasks/' + task.id + '/result');
  return lines.join('\n');
}

function showHandoff(task) {
  state.handoff = task;
  const p = task.payload || {};
  const itemNotes = (p.items || []).filter((i) => (i.note || '').trim());
  const parts = [];
  if (itemNotes.length) {
    parts.push(
      'Промпты пунктов (важнее общего):\n' +
        itemNotes.map((i) => `✎ ${i.path}\n${i.note}`).join('\n\n')
    );
  }
  parts.push('Общий промпт: ' + (p.prompt || (task.result && task.result.prompt) || 'удалить выделенное (по умолчанию)'));
  $('#handoffBody').innerHTML = `<div class="handoff-prompt">${esc(parts.join('\n\n'))}</div>
    <div class="muted">Пунктов: ${(p.items || []).length} · ${fmtBytes((p.items || []).reduce((s, i) => s + (i.size || 0), 0))}</div>`;
  $('#handoff').classList.remove('hidden');
  $('#handoff').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function copyText(text, okMessage) {
  const done = () => toast(okMessage);
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
  } else {
    fallbackCopy(text, done);
  }
}

function fallbackCopy(text, done) {
  const ta = document.createElement('textarea');
  ta.value = text;
  document.body.appendChild(ta);
  ta.select();
  try {
    document.execCommand('copy');
    done();
  } catch {
    toast('Не удалось скопировать', true);
  }
  ta.remove();
}

/* ------------------------------ presets ------------------------------ */

function applyPreset(kind) {
  if (!state.result) return;
  if (kind === 'clear') {
    state.selection.clear();
    state.promptOpen.clear();
  } else {
    for (const g of state.result.groups || []) {
      for (const item of g.items || []) {
        if (item.safety === 'protected') continue;
        const take = kind === 'safe' ? item.safety === 'safe' : kind === 'big' ? item.size >= 1073741824 : false;
        if (!take) continue;
        if (!state.selection.has(item.path) && !isUnderSelected(item.path)) {
          state.selection.set(item.path, {
            path: item.path,
            name: item.name,
            size: item.size,
            group: item.group,
            note: ''
          });
        }
      }
    }
  }
  updateBottom();
  renderGroups();
}

/* ------------------------------ system actions ------------------------------ */

function renderActions() {
  const actions = (state.status && state.status.actions) || [];
  const admin = !!(state.status && state.status.admin);
  $('#actions').innerHTML = actions
    .map((a) => {
      const locked = a.admin && !admin;
      return `<div class="action">
        <b>${esc(a.title)} ${a.admin ? '<span class="tag t-warn">админ</span>' : ''}</b>
        <span>${esc(a.desc)}</span>
        <button class="small ${a.danger === 'medium' ? 'ghost' : ''}" data-action="${esc(a.id)}"
          ${locked ? 'title="Нужны права администратора"' : ''}>Выполнить</button>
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

function openConfirm({ title, body, confirmText, onConfirm }) {
  const modal = document.createElement('div');
  modal.className = 'modal-back';
  modal.innerHTML = `<div class="modal" style="max-width:540px">
    <div class="modal-head"><h2>${esc(title)}</h2><button class="close-x" data-close>×</button></div>
    <div class="modal-body"><div class="info-box">${body}</div></div>
    <div class="modal-foot">
      <button data-close>Отмена</button>
      <button class="danger" id="simpleGo">${esc(confirmText || 'Выполнить')}</button>
    </div>
  </div>`;
  $('#modalRoot').appendChild(modal);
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
    $('#history').innerHTML = res.tasks.length
      ? res.tasks
          .map((t) => {
            const p = t.payload || {};
            const r = t.result || {};
            let summary = t.progress ? t.progress.message : '';
            if (t.type === 'scan' && t.status === 'done') {
              const n = (r.totals && r.totals.items) || 0;
              summary = `${n} ${plural(n, 'пункт', 'пункта', 'пунктов')} · ${fmtBytes((r.totals && r.totals.candidateSize) || 0)}`;
            } else if (p.action === 'delete' && t.status === 'done') {
              summary = `удалено ${r.deleted || 0} · ${fmtBytes(r.freedBytes || 0)}`;
            } else if (p.action === 'move' && t.status === 'done') {
              summary = `перемещено ${r.moved || 0} → ${r.target || ''}`;
            } else if (t.status === 'needs_agent') {
              summary = 'ждёт ИИ-агента';
            } else if (t.error) {
              summary = t.error;
            }
            const label = t.type === 'scan' ? 'скан' : p.action === 'move' ? 'перенос' : p.action === 'custom' ? 'своя задача' : 'удаление';
            return `<div class="history-item">
              <div class="h-head">
                <b>#${esc(t.id)}</b>
                <span class="tag t-dim">${esc(label)}</span>
                <span class="h-status ${esc(t.status)}">${esc(t.status)}</span>
                <span class="muted">${esc(fmtTime(t.finishedAt || t.createdAt))}</span>
              </div>
              <div class="h-summary">${esc(summary || '')}</div>
            </div>`;
          })
          .join('')
      : '<div class="muted">Пока пусто — агент ещё ничего не выполнял.</div>';
  } catch {
    /* ignore */
  }
}

/* ------------------------------ events ------------------------------ */

function bindEvents() {
  $('#scanBtn').addEventListener('click', scan);
  $('#stopBtn').addEventListener('click', stopApp);
  $('#agentStartBtn').addEventListener('click', () => startAgent(false));
  $('#agentAdminBtn').addEventListener('click', () => startAgent(true));
  $('#cancelTaskBtn').addEventListener('click', cancelTask);

  $('#drives').addEventListener('click', (e) => {
    const card = e.target.closest('.drive');
    if (!card) return;
    state.drive = state.drives.find((d) => d.letter === card.dataset.drive) || state.drive;
    renderDrives();
    renderHero();
  });
  $('#drives').addEventListener('dblclick', (e) => {
    if (e.target.closest('.drive')) scan();
  });

  $('#globalPrompt').value = state.globalPrompt;
  $('#globalPrompt').addEventListener('input', (e) => {
    state.globalPrompt = e.target.value;
    localStorage.setItem('cleaner-ai-prompt', state.globalPrompt);
  });

  $('#applyPrompt').value = state.applyPrompt;
  $('#applyPrompt').addEventListener('input', (e) => {
    state.applyPrompt = e.target.value;
    localStorage.setItem('cleaner-ai-apply-prompt', state.applyPrompt);
    updateBottom();
  });

  $('#search').addEventListener('input', (e) => {
    state.filter = e.target.value.trim();
    renderGroups();
  });

  $('#resultsToolbar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-preset]');
    if (btn) applyPreset(btn.dataset.preset);
  });

  $('#applyBtn').addEventListener('click', openApplyModal);

  $('#elevateBtn').addEventListener('click', async () => {
    try {
      const res = await api('/api/elevate', { method: 'POST', body: {} });
      if (res.already) return refreshStatus(true);
      if (res.ok && res.port) {
        toast('Перезапускаю от администратора…');
        setTimeout(() => (location.href = `http://127.0.0.1:${res.port}/`), 1200);
      } else {
        toast(res.error || 'Не удалось получить права', true);
      }
    } catch (err) {
      toast(err.message, true);
    }
  });

  $('#handoffCopy').addEventListener('click', () => {
    if (!state.handoff) return;
    copyText(taskText(state.handoff), 'Задача скопирована — вставьте её ИИ-агенту');
  });
  $('#handoffHide').addEventListener('click', () => $('#handoff').classList.add('hidden'));

  $('#actions').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const id = btn.dataset.action;
    const action = ((state.status && state.status.actions) || []).find((a) => a.id === id);
    openConfirm({
      title: action ? action.title : 'Выполнить действие',
      body: (action ? esc(action.desc) : '') + (action && action.admin && state.status && !state.status.admin ? '<br><br>Потребуются права администратора.' : ''),
      confirmText: 'Выполнить',
      onConfirm: () => runAction(id)
    });
  });

  $('#groups').addEventListener('click', (e) => {
    const gPrompt = e.target.closest('[data-group-prompt]');
    if (gPrompt) {
      const id = gPrompt.dataset.groupPrompt;
      state.openGroups.add(id);
      if (state.groupPromptOpen.has(id)) state.groupPromptOpen.delete(id);
      else state.groupPromptOpen.add(id);
      renderGroups();
      const ta = document.querySelector(`[data-group-prompt-input="${CSS.escape(id)}"]`);
      if (ta) ta.focus();
      return;
    }
    const closePrompt = e.target.closest('[data-prompt-close]');
    if (closePrompt) {
      state.promptOpen.delete(closePrompt.dataset.promptClose);
      renderGroups();
      return;
    }
    const pBtn = e.target.closest('[data-prompt]');
    if (pBtn) {
      const path = pBtn.dataset.prompt;
      if (!state.selection.has(path)) setSelection(path, true);
      if (state.promptOpen.has(path)) state.promptOpen.delete(path);
      else state.promptOpen.add(path);
      renderGroups();
      const ta = document.querySelector(`[data-note-input="${CSS.escape(path)}"]`);
      if (ta) ta.focus();
      return;
    }
    const openBtn = e.target.closest('[data-open]');
    if (openBtn) {
      openPath(openBtn.dataset.open);
      return;
    }
    const expand = e.target.closest('[data-expand]');
    if (expand) {
      const path = expand.dataset.expand;
      if (state.expanded.has(path)) state.expanded.delete(path);
      else state.expanded.add(path);
      renderGroups();
      return;
    }
    const head = e.target.closest('[data-group-head]');
    if (head && !e.target.closest('input')) {
      const id = head.dataset.groupHead;
      if (state.openGroups.has(id)) state.openGroups.delete(id);
      else state.openGroups.add(id);
      renderGroups();
    }
  });

  $('#groups').addEventListener('change', (e) => {
    const noteTa = e.target.closest('textarea[data-note-input]');
    if (noteTa) {
      const sel = state.selection.get(noteTa.dataset.noteInput);
      if (sel) sel.note = noteTa.value;
      updateBottom();
      return;
    }
    const groupTa = e.target.closest('textarea[data-group-prompt-input]');
    if (groupTa) {
      state.groupPrompts.set(groupTa.dataset.groupPromptInput, groupTa.value);
      updateBottom();
      return;
    }
    const cb = e.target.closest('input[data-check]');
    if (cb) {
      setSelection(cb.dataset.check, cb.checked);
      return;
    }
    const gc = e.target.closest('input[data-group-check]');
    if (gc) {
      const group = (state.result.groups || []).find((g) => g.id === gc.dataset.groupCheck);
      if (!group) return;
      const items = (group.items || []).filter(matchesFilter).filter((i) => i.safety !== 'protected');
      if (gc.checked) {
        for (const item of items) {
          if (state.selection.has(item.path) || isUnderSelected(item.path)) continue;
          state.selection.set(item.path, {
            path: item.path,
            name: item.name,
            size: item.size,
            group: item.group,
            note: ''
          });
        }
      } else {
        for (const item of items) {
          state.selection.delete(item.path);
          state.promptOpen.delete(item.path);
        }
      }
      updateBottom();
      renderGroups();
    }
  });

  $('#groups').addEventListener('input', (e) => {
    const gta = e.target.closest('textarea[data-group-prompt-input]');
    if (gta) {
      const id = gta.dataset.groupPromptInput;
      state.groupPrompts.set(id, gta.value);
      const has = !!gta.value.trim();
      const section = gta.closest('.group');
      if (section) {
        const btn = section.querySelector('[data-group-prompt]');
        if (btn) {
          btn.classList.toggle('has', has);
          btn.textContent = has ? '✎ раздел' : '+ промпт';
        }
        const title = section.querySelector('.group-title b');
        let tag = title && title.querySelector('.tag.t-prompt');
        if (title && has && !tag) {
          tag = document.createElement('span');
          tag.className = 'tag t-prompt';
          tag.textContent = '✎ промпт раздела';
          title.appendChild(tag);
        } else if (title && !has && tag) {
          tag.remove();
        }
      }
      updateBottom();
      return;
    }
    const ta = e.target.closest('textarea[data-note-input]');
    if (!ta) return;
    const path = ta.dataset.noteInput;
    const sel = state.selection.get(path);
    if (sel) sel.note = ta.value;
    const chip = document.querySelector(`[data-prompt-text="${CSS.escape(path)}"]`);
    if (chip) {
      chip.textContent = ta.value.trim() ? '✎ ' + ta.value : '';
      chip.classList.toggle('hidden', !ta.value.trim());
    }
    const btn = document.querySelector(`[data-prompt="${CSS.escape(path)}"]`);
    if (btn) {
      btn.classList.toggle('has', !!ta.value.trim());
      btn.textContent = ta.value.trim() ? '✎ промпт' : '+ промпт';
    }
    updateBottom();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') $$('.modal-back').forEach((m) => m.remove());
  });
}

/* ------------------------------ init ------------------------------ */

async function init() {
  bindEvents();
  try {
    await refreshStatus(true);
  } catch (err) {
    toast('Не удалось подключиться к серверу: ' + err.message, true);
  }
  pollAgent();
  setInterval(pollAgent, 2500);
  loadHistory();
  renderGroups();
  updateBottom();
}

init();
