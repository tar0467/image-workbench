// Shared DOM / formatting helpers. No dependencies.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

export function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

export function uid(prefix = 'n') {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

export function debounce(fn, ms) {
  let t = null;
  const wrapped = (...args) => { clearTimeout(t); t = setTimeout(() => { t = null; fn(...args); }, ms); };
  wrapped.flush = (...args) => { if (t) { clearTimeout(t); t = null; fn(...args); } };
  wrapped.cancel = () => { if (t) { clearTimeout(t); t = null; } };
  return wrapped;
}

/* ------------------------------- icons ------------------------------- */
const ICONS = {
  plus: 'M12 5v14M5 12h14',
  minus: 'M5 12h14',
  x: 'M18 6 6 18M6 6l12 12',
  check: 'M20 6 9 17l-5-5',
  image: 'M3 5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M8.5 7.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z M21 15l-5-5L5 21',
  text: 'M4 6h16M4 12h12M4 18h8',
  audio: 'M3 10v4M7.5 6v12M12 3v18M16.5 8v8M21 10v4',
  video: 'M23 7l-7 5 7 5V7z M3 5h13a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
  cube: 'M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z M3.27 6.96 12 12.01l8.73-5.05 M12 22.08V12',
  sliders: 'M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6',
  folder: 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z',
  'chevron-right': 'M9 18l6-6-6-6',
  'chevron-down': 'M6 9l6 6 6-6',
  trash: 'M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6M10 11v6M14 11v6',
  copy: 'M9 9h11a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2z M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1',
  refresh: 'M23 4v6h-6M1 20v-6h6M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15',
  retry: 'M1 4v6h6M3.5 15a9 9 0 1 0 2.1-9.4L1 10',
  download: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3',
  upload: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12',
  'zoom-in': 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35M11 8v6M8 11h6',
  'zoom-out': 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35M8 11h6',
  fit: 'M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M3 16v3a2 2 0 0 0 2 2h3M16 21h3a2 2 0 0 0 2-2v-3',
  search: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35',
  eye: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0z',
  play: 'M5 3l14 9-14 9V3z',
  columns: 'M4 3h6v18H4zM14 3h6v18h-6z',
  clock: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 6v6l4 2',
  coin: 'M12 1v22M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6',
  link: 'M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71',
  alert: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20zM12 16v-4M12 8h.01',
  pencil: 'M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z',
  sparkles: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9L12 3z M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8.8-2z',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM14 14h7v7h-7zM3 14h7v7H3z',
  move: 'M5 9l-3 3 3 3M9 5l3-3 3 3M15 19l-3 3-3-3M19 9l3 3-3 3M2 12h20M12 2v20',
  'arrow-left': 'M19 12H5M12 19l-7-7 7-7',
  save: 'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2zM17 21v-8H7v8M7 3v5h8',
  history: 'M3 3v5h5M3.05 13A9 9 0 1 0 6 5.3L3 8M12 7v5l4 2',
  plug: 'M9 2v6M15 2v6M7 8h10v4a5 5 0 0 1-5 5 5 5 0 0 1-5-5V8zM12 17v5',
  list: 'M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01',
  'folder-plus': 'M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z M12 11v6M9 14h6',
  layers: 'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5',
  zap: 'M13 2L3 14h9l-1 8 10-12h-9l1-8z',
  'rotate-zoom': 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.35-4.35M11 8v6M8 11h6',
};

export function icon(name, size = 16) {
  const d = ICONS[name] || ICONS.info;
  return `<svg class="ico" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${d}"/></svg>`;
}

/** Fill every element carrying data-icon with its svg (idempotent). */
export function hydrateIcons(root = document) {
  $$('[data-icon]', root).forEach((el) => {
    if (el.dataset.iconDone) return;
    const name = el.dataset.icon;
    const size = Number(el.dataset.iconSize) || 16;
    el.insertAdjacentHTML('afterbegin', icon(name, size));
    el.dataset.iconDone = '1';
  });
}

/* ------------------------------ formatting ------------------------------ */
function pad(n) { return String(n).padStart(2, '0'); }
export function fmtTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
export function fmtDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
export function fmtRel(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return `${s} 秒前`;
  if (s < 3600) return `${Math.floor(s / 60)} 分钟前`;
  if (s < 86400) return `${Math.floor(s / 3600)} 小时前`;
  return fmtDateTime(ts);
}
export function fmtBytes(n) {
  if (n == null) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / 1048576).toFixed(2)} MB`;
}
export function fmtDur(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, '0')}s`;
}
export function fmtCost(cost, source) {
  if (cost == null) return '费用未提供';
  const cur = 'USD';
  const num = cost >= 0.01 ? cost.toFixed(4).replace(/0+$/, '').replace(/\.$/, '') : cost.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  return `${cur === 'USD' ? '$' : cur}${num}` + (source === 'estimate' ? '（估）' : '');
}
export function fmtSize(w, h) { return w && h ? `${w}×${h}` : '—'; }

export function providerLabel(p) { return p ? p.name : '未选择服务商'; }
export function modelDisplay(providerOrNull, modelId) {
  if (!modelId) return '—';
  const m = providerOrNull && (providerOrNull.models || []).find((x) => x.id === modelId);
  if (m && m.label) return m.label;
  return modelId;
}

/* -------------------------------- toast -------------------------------- */
export function toast(msg, type = 'info', ms = 2800) {
  const box = $('#toasts');
  if (!box) return;
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const ic = type === 'ok' ? 'check' : type === 'error' ? 'alert' : type === 'warn' ? 'alert' : 'info';
  el.innerHTML = `<span class="toast-ic">${icon(ic, 15)}</span><span class="toast-msg">${esc(msg)}</span>`;
  box.appendChild(el);
  requestAnimationFrame(() => el.classList.add('show'));
  const ttl = Math.max(ms, Math.min(7000, 1400 + String(msg).length * 45));
  setTimeout(() => { el.classList.remove('show'); setTimeout(() => el.remove(), 260); }, ttl);
  el.addEventListener('click', () => el.remove());
}

/* -------------------------------- modals -------------------------------- */
const modalStack = [];
export function hasOpenModal() { return modalStack.length > 0; }

/**
 * openModal({title, body, className, width, onMount, onClose, footer})
 * body: HTML string or Node. Returns {el, close, setTitle, query}.
 */
export function openModal(opts = {}) {
  const root = $('#modalRoot');
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const box = document.createElement('div');
  box.className = `modal ${opts.className || ''}`;
  if (opts.width) box.style.width = `min(${opts.width}px, calc(100vw - 32px))`;
  box.innerHTML = `
    <div class="modal-head">
      <div class="modal-title">${esc(opts.title || '')}</div>
      <button class="icon-btn modal-close" title="关闭 (Esc)">${icon('x', 18)}</button>
    </div>
    <div class="modal-body"></div>
    ${opts.footer ? '<div class="modal-foot"></div>' : ''}
  `;
  const bodyEl = box.querySelector('.modal-body');
  if (typeof opts.body === 'string') bodyEl.innerHTML = opts.body;
  else if (opts.body instanceof Node) bodyEl.appendChild(opts.body);
  if (opts.footer) {
    const f = box.querySelector('.modal-foot');
    if (typeof opts.footer === 'string') f.innerHTML = opts.footer; else if (opts.footer instanceof Node) f.appendChild(opts.footer);
  }
  overlay.appendChild(box);
  root.appendChild(overlay);
  let closed = false;
  const entry = {
    el: overlay, box, close: () => close(), bodyEl,
    setTitle: (t) => { box.querySelector('.modal-title').textContent = t; },
  };
  function close(result) {
    if (closed) return;
    closed = true;
    const i = modalStack.indexOf(entry);
    if (i >= 0) modalStack.splice(i, 1);
    overlay.classList.remove('show');
    setTimeout(() => overlay.remove(), 140);
    if (typeof opts.onClose === 'function') { try { opts.onClose(result); } catch (e) { console.error(e); } }
  }
  box.querySelector('.modal-close').addEventListener('click', () => close());
  overlay.addEventListener('pointerdown', (e) => { if (e.target === overlay && opts.dismissable !== false) close(); });
  modalStack.push(entry);
  requestAnimationFrame(() => overlay.classList.add('show'));
  if (typeof opts.onMount === 'function') opts.onMount(entry);
  return entry;
}

export function closeTopModal() {
  const top = modalStack[modalStack.length - 1];
  if (top) { top.close(); return true; }
  return false;
}

/** Simple text-input dialog → Promise<string|null> */
export function askText({ title, label = '', value = '', placeholder = '', okText = '确定' }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    const m = openModal({
      title, width: 420, className: 'modal-sm',
      body: `
        <div class="field">
          ${label ? `<div class="field-head"><label>${esc(label)}</label></div>` : ''}
          <input class="input big-input" id="askTextInput" value="${esc(value)}" placeholder="${esc(placeholder)}" maxlength="60">
        </div>`,
      footer: `<button class="btn ghost" data-act="cancel">取消</button><button class="btn primary" data-act="ok">${esc(okText)}</button>`,
      onMount: ({ box, close }) => {
        const input = box.querySelector('#askTextInput');
        const submit = () => { const v = input.value.trim(); if (!v) { input.focus(); return; } done(v); close(); };
        input.focus(); input.select();
        input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
        box.querySelector('[data-act="ok"]').addEventListener('click', submit);
        box.querySelector('[data-act="cancel"]').addEventListener('click', () => close());
      },
      onClose: () => done(null),
    });
    return m;
  });
}

/** Confirm dialog → Promise<boolean> */
export function confirmDlg({ title = '确认操作', message = '', okText = '确定', danger = false }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    openModal({
      title, width: 430, className: 'modal-sm',
      body: `<div class="confirm-msg">${esc(message)}</div>`,
      footer: `<button class="btn ghost" data-act="cancel">取消</button><button class="btn ${danger ? 'danger' : 'primary'}" data-act="ok">${esc(okText)}</button>`,
      onMount: ({ box, close }) => {
        box.querySelector('[data-act="ok"]').addEventListener('click', () => { done(true); close(); });
        box.querySelector('[data-act="cancel"]').addEventListener('click', () => { done(false); close(); });
      },
      onClose: () => done(false),
    });
  });
}

export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); toast('已复制到剪贴板', 'ok', 1600); return true; }
  } catch (e) { /* fall through */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    toast(ok ? '已复制到剪贴板' : '复制失败，请手动复制', ok ? 'ok' : 'error', 1600);
    return ok;
  } catch (e) { toast('复制失败', 'error'); return false; }
}

export function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error(`读取文件失败: ${file.name}`));
    fr.readAsDataURL(file);
  });
}
