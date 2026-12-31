// Global client state, event bus, API helpers and shared domain logic.
import { toast, readFileAsDataURL } from './util.js';

/* ------------------------------ state ------------------------------ */
export const S = {
  ready: false,
  settings: { concurrency: 2, maxRetries: 1, cozyclay: { enabled: true } },
  providers: [],
  projects: [],
  baseCategories: [], categoriesByProject: {},
  get categories() { return projectCategories(this.projectId); },
  canvases: [],
  assets: [],
  tasks: [],
  promptHistory: [],
  logs: [],
  server: {},
  projectId: null,
  canvasId: null,
  canvas: null, // { id, projectId, name, nodes:[], edges:[], viewport }
  view: { type: 'canvas', category: null },
  selNodes: new Set(),
  selEdge: null,
  compareIds: [],
  panel: {
    providerId: null, models: [], mode: 't2i', prompt: '', negative: '', refs: [], refRoles: [],
    ratio: '1:1', resolution: '1K', quality: '', n: 1, category: 'char', retries: 1, extra: '',
    targetNodeId: null,
  },
  ui: { tab: 'gen', railCollapsed: false },
};

/* ------------------------------- bus ------------------------------- */
const listeners = new Map();
export function on(evt, fn) {
  if (!listeners.has(evt)) listeners.set(evt, new Set());
  listeners.get(evt).add(fn);
  return () => listeners.get(evt) && listeners.get(evt).delete(fn);
}
export function emit(evt, payload) {
  const set = listeners.get(evt);
  if (!set) return;
  for (const fn of Array.from(set)) {
    try { fn(payload); } catch (e) { console.error(`[bus] handler for "${evt}" failed:`, e); }
  }
}

/* ------------------------------- api ------------------------------- */
export async function api(path, { method = 'GET', body } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (e) {
    throw new Error('无法连接本地服务（请确认服务仍在运行）');
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : {}; } catch (e) { /* not json */ }
  if (!res.ok) {
    const msg = (json && json.error && json.error.message) || text.slice(0, 240) || `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    err.payload = json;
    throw err;
  }
  return json || {};
}

/* ------------------------------ prefs ------------------------------ */
const PREFS_KEY = 'wb.prefs.v1';
let prefsApplied = false;
export function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      projectId: S.projectId, canvasId: S.canvasId, tab: S.ui.tab,
      panel: {
        providerId: S.panel.providerId, mode: S.panel.mode, ratio: S.panel.ratio, resolution: S.panel.resolution,
        quality: S.panel.quality, n: S.panel.n, category: S.panel.category, retries: S.panel.retries,
        extra: S.panel.extra, negative: S.panel.negative,
      },
    }));
  } catch (e) { /* storage disabled */ }
}
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || 'null'); } catch (e) { return null; }
}

/* ------------------------------ lookups ------------------------------ */
export const assetById = (id) => S.assets.find((a) => a.id === id) || null;
export const taskById = (id) => S.tasks.find((t) => t.id === id) || null;
export const providerById = (id) => S.providers.find((p) => p.id === id) || null;
export const projectById = (id) => S.projects.find((p) => p.id === id) || null;
export const currentProject = () => projectById(S.projectId);
export function projectCategories(projectId = S.projectId) {
  const configured = S.categoriesByProject[projectId];
  if (Array.isArray(configured)) return configured;
  return S.baseCategories.concat(projectById(projectId)?.customCategories || []);
}
export const categoryById = (id, projectId = S.projectId) => projectCategories(projectId).find((c) => c.id === id) || null;
export function categoryPath(id, projectId = S.projectId) {
  const names = [], seen = new Set();
  while (id && !seen.has(id)) {
    seen.add(id);
    const c = categoryById(id, projectId);
    if (!c) break;
    names.unshift(c.name);
    id = c.parentId;
  }
  return names.join(' / ');
}
export const currentProvider = () => providerById(S.panel.providerId);
export const mediaCategories = (projectId = S.projectId, kind = null) => projectCategories(projectId)
  .filter((c) => !c.special && (!kind || (c.media ? c.media === kind : kind !== 'video')));
export const imageCategories = (projectId = S.projectId) => mediaCategories(projectId, 'image');

export function assetUrl(asset, download = false) {
  if (!asset) return '';
  const p = '/files/' + String(asset.relPath).split('/').map(encodeURIComponent).join('/');
  return download ? `${p}?download=${encodeURIComponent(asset.filename || 'file')}` : p;
}
export function modelName(provider, modelId) {
  const m = provider && (provider.models || []).find((x) => x.id === modelId);
  return m && m.label ? m.label : modelId;
}

/* ----------------------------- model sizes ----------------------------- */
export const RATIOS = [
  { id: '1:1', label: '1:1' }, { id: '4:3', label: '4:3' }, { id: '3:2', label: '3:2' },
  { id: '16:9', label: '16:9' }, { id: '21:9', label: '21:9' }, { id: '3:4', label: '3:4' },
  { id: '2:3', label: '2:3' }, { id: '9:16', label: '9:16' }, { id: 'auto', label: '自动' },
];
export const RATIO_MAP = { '1:1': 1, '4:3': 4 / 3, '3:2': 1.5, '16:9': 16 / 9, '21:9': 21 / 9, '3:4': 3 / 4, '2:3': 2 / 3, '9:16': 9 / 16 };

// Auto follows reference #1. Without a reference, default to 16:9.
export function computeSize(modelCfg, ratio, resolution, ref = S.panel.mode === 'i2i' ? assetById(S.panel.refs[0]) : null) {
  const valid = ref?.width > 0 && ref?.height > 0;
  const inherit = resolution === 'original' && valid;
  const r = valid && (inherit || ratio === 'auto')
    ? ref.width/ref.height
    : RATIO_MAP[ratio] || (ratio === 'auto' ? 16/9 : 1);
  if (modelCfg?.sizeMode === 'openai') {
    if (Math.abs(r-1) < .08) return '1024x1024';
    return r > 1 ? '1536x1024' : '1024x1536';
  }
  if (inherit && Math.max(ref.width,ref.height)<=2048) return ref.width+'x'+ref.height;
  const L = inherit || resolution === '2K' ? 2048 : 1024;
  const snap = v => Math.max(16,Math.round(v / 16)*16);
  return r>=1 ? L+'x'+snap(L/r) : snap(L*r)+'x'+L;
}

/* ---------------------------- panel helpers ---------------------------- */
export function enabledModels(provider) {
  return ((provider && provider.models) || []).filter((m) => m.enabled !== false);
}
export function compatibleModels(provider, mode) {
  return enabledModels(provider).filter((m) => (mode === 'i2i' ? !!(m.capabilities && m.capabilities.i2i) : !!(m.capabilities && m.capabilities.t2i)));
}
export function selectedPanelModels() {
  const p = currentProvider();
  if (!p) return [];
  const compat = compatibleModels(p, S.panel.mode);
  const picked = new Set(S.panel.models);
  return compat.filter((m) => picked.has(m.id));
}
export function normalizePanel() {
  const p = currentProvider();
  if (!p) { S.panel.models = []; S.panel.refs = []; return; }
  if (!S.providers.some((x) => x.id === S.panel.providerId)) S.panel.providerId = p.id;
  if (!['t2i', 'i2i'].includes(S.panel.mode)) S.panel.mode = 't2i';
  const compatIds = new Set(compatibleModels(p, S.panel.mode).map((m) => m.id));
  S.panel.models = S.panel.models.filter((id) => compatIds.has(id));
  const oldRefs = S.panel.refs;
  S.panel.refs = S.panel.refs.filter((id) => S.assets.some((a) => a.id === id && a.kind === 'image')).slice(0, 8);
  S.panel.refRoles = S.panel.refs.map(id=>S.panel.refRoles?.[oldRefs.indexOf(id)] || '');
  if (S.panel.mode === 'i2i' && !S.panel.refs.length && S.panel._autoI2i) { S.panel.mode = 't2i'; S.panel._autoI2i = false; }
  if (!S.panel.refs.length) S.panel._autoI2i = false;
  if (S.panel.mode !== 'i2i') S.panel._autoI2i = false;
  if (!RATIOS.some((r) => r.id === S.panel.ratio)) S.panel.ratio = '1:1';
  if (!['1K','2K','original'].includes(S.panel.resolution)) S.panel.resolution = '2K';
  if (S.panel.resolution === 'original' && (!S.panel.refs.length || S.panel.mode !== 'i2i')) S.panel.resolution='1K';
  S.panel.n = Math.max(1, Math.min(8, Math.round(Number(S.panel.n) || 1)));
  if (!imageCategories().some((c) => c.id === S.panel.category)) S.panel.category = 'char';
}
export function panelChanged() {
  normalizePanel();
  savePrefs();
  emit('panel');
}
export function addRefs(ids) {
  const valid = [];
  for (const id of ids) {
    if (valid.includes(id) || S.panel.refs.includes(id)) continue;
    if (S.assets.some((a) => a.id === id && a.kind === 'image')) valid.push(id);
  }
  if (!valid.length) return 0;
  const room = 8 - S.panel.refs.length;
  if (room <= 0) { toast('参考图最多 8 张', 'warn'); return 0; }
  S.panel.refs.push(...valid.slice(0, room));
  if (S.panel.refs.length === Math.min(valid.length,room)) S.panel.ratio='auto';
  if (S.panel.mode !== 'i2i') { S.panel.mode = 'i2i'; S.panel._autoI2i = true; }
  panelChanged();
  closeCompareTraySilently();
  const added = Math.min(valid.length, room);
  if (valid.length > room) toast(`参考图最多 8 张，已添加 ${room} 张`, 'warn');
  return added;
}
export function removeRef(id) {
  const idx = S.panel.refs.indexOf(id);
  if (idx>=0) S.panel.refRoles.splice(idx,1);
  S.panel.refs = S.panel.refs.filter((x) => x !== id);
  if (!S.panel.refs.length && S.panel.mode === 'i2i') { S.panel.mode = 't2i'; S.panel._autoI2i = false; }
  panelChanged();
}
function closeCompareTraySilently() { /* placeholder for symmetry */ }

/* ---------------------- canvas blank-node generation target ---------------------- */
// Images wired to a node by canvas edges (either direction) become its reference images.
export function nodeLinkedRefs(nodeId) {
  if (!S.canvas || !nodeId) return [];
  const out = [];
  for (const e of S.canvas.edges || []) {
    if (e.to !== nodeId && e.from !== nodeId) continue;
    const other = S.canvas.nodes.find((n) => n.id === (e.to === nodeId ? e.from : e.to));
    if (!other || other.blank || other.type !== 'image' || !other.assetId) continue;
    const a = assetById(other.assetId);
    if (a && a.kind === 'image' && !out.includes(a.id)) out.push(a.id);
  }
  return out.slice(0, 8);
}
export function nodeLinkedText(nodeId) {
  if (!S.canvas || !nodeId) return '';
  const texts = [];
  for (const e of S.canvas.edges || []) {
    if (e.to !== nodeId && e.from !== nodeId) continue;
    const other = S.canvas.nodes.find((n) => n.id === (e.to === nodeId ? e.from : e.to));
    if (other && other.type === 'text' && (other.text || '').trim()) texts.push(other.text.trim());
  }
  return texts.join('\n').slice(0, 20000);
}
/** Keep the panel's reference list in sync with images wired to the bound blank node. */
export function syncTargetRefs() {
  const id = S.panel.targetNodeId;
  if (!id) return;
  const node = S.canvas && S.canvas.nodes.find((n) => n.id === id);
  if (!node || !node.blank) return;
  const linked = nodeLinkedRefs(id);
  S.panel.refs = linked;
  S.panel.refRoles = linked.map(() => '');
  if (linked.length) S.panel.mode = 'i2i';
  else if (S.panel.mode === 'i2i') S.panel.mode = 't2i';
  S.panel._autoI2i = false;
}
/** Bind the right-hand generation panel to a blank canvas node (saving the user's own refs first). */
export function bindGenTarget(node) {
  if (!node || !node.blank) return;
  if (!S.panel.targetNodeId) {
    S.panel._savedRefs = { refs: [...S.panel.refs], refRoles: [...S.panel.refRoles], mode: S.panel.mode, ratio: S.panel.ratio };
  }
  S.panel.targetNodeId = node.id;
  syncTargetRefs();
  emit('panel-target', node);
  panelChanged();
}
/** Unbind and restore the refs / mode / ratio saved before binding. */
export function clearGenTarget() {
  if (!S.panel.targetNodeId) return;
  S.panel.targetNodeId = null;
  const sv = S.panel._savedRefs;
  S.panel._savedRefs = null;
  if (sv) {
    S.panel.refs = sv.refs.filter((id) => S.assets.some((a) => a.id === id && a.kind === 'image'));
    S.panel.refRoles = S.panel.refs.map((id) => sv.refRoles[sv.refs.indexOf(id)] || '');
    S.panel.mode = sv.mode === 'i2i' && S.panel.refs.length ? 'i2i' : 't2i';
    S.panel.ratio = sv.ratio;
  }
  emit('panel-target', null);
  panelChanged();
}

/* ------------------------- clipboard image ------------------------- */
async function blobToPng(blob) {
  const canvas = document.createElement('canvas');
  let w = 0, h = 0, draw = null;
  if (typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(blob);
    w = bmp.width; h = bmp.height;
    draw = (ctx) => ctx.drawImage(bmp, 0, 0);
  } else {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('图片解码失败'));
        el.src = url;
      });
      w = img.naturalWidth; h = img.naturalHeight;
      draw = (ctx) => ctx.drawImage(img, 0, 0);
    } finally { URL.revokeObjectURL(url); }
  }
  if (!w || !h) throw new Error('图片尺寸无效');
  canvas.width = w; canvas.height = h;
  draw(canvas.getContext('2d'));
  const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
  if (!png) throw new Error('PNG 转换失败');
  return png;
}
/** Copy an image asset's pixels to the system clipboard as PNG (pastes into other apps). */
export async function copyAssetImage(assetOrId) {
  const a = typeof assetOrId === 'string' ? assetById(assetOrId) : assetOrId;
  if (!a || a.kind !== 'image') { toast('只有图片可以复制到剪贴板', 'warn'); return false; }
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.write !== 'function' || typeof window.ClipboardItem !== 'function') {
      throw new Error('当前浏览器不支持写入图片剪贴板');
    }
    const res = await fetch(assetUrl(a), { cache: 'no-store' });
    if (!res.ok) throw new Error('读取原图失败（HTTP ' + res.status + '）');
    const raw = await res.blob();
    if (!/^image\//i.test(raw.type || '')) throw new Error('素材不是图片');
    const png = raw.type === 'image/png' ? raw : await blobToPng(raw);
    await navigator.clipboard.write([new window.ClipboardItem({ 'image/png': png })]);
    toast('已复制图片到剪贴板', 'ok', 1600);
    return true;
  } catch (e) {
    toast('复制图片失败：' + (e && e.message ? e.message : '未知错误'), 'error', 3600);
    return false;
  }
}

/* ------------------------- prompt history ------------------------- */
export async function clearPromptHistory(projectId = S.projectId) {
  const res = await api('/api/history/clear', { method: 'POST', body: { projectId } });
  S.promptHistory = S.promptHistory.filter((h) => h.projectId !== projectId);
  emit('history', null);
  return res.removed || 0;
}

export function applyAssetToPanel(asset) {
  if (!asset || asset.source !== 'generated') { toast('这张图片没有可复用的生成参数', 'warn'); return false; }
  const prov = providerById(asset.providerId);
  const task = taskById(asset.taskId);
  S.panel.prompt = asset.prompt || '';
  S.panel.negative = asset.negativePrompt || '';
  if (prov) S.panel.providerId = prov.id;
  const mcfg = prov && (prov.models || []).find((m) => m.id === asset.model && m.enabled !== false);
  S.panel.models = mcfg ? [asset.model] : [];
  S.panel.mode = asset.mode === 'i2i' ? 'i2i' : 't2i';
  const p = asset.params || {};
  if (p.ratio) S.panel.ratio = p.ratio;
  if (p.resolution) S.panel.resolution = p.resolution;
  if (p.quality !== undefined) S.panel.quality = p.quality || '';
  if (p.n) S.panel.n = p.n;
  S.panel.extra = p.extra ? JSON.stringify(p.extra) : '';
  if (asset.category) S.panel.category = asset.category;
  S.panel.refs = [...(task?.references || asset.references || p.references || [])];
  S.panel.refRoles = [...(task?.refRoles || asset.refRoles || p.refRoles || [])];
  if (S.panel.refs.length) S.panel.mode = 'i2i';
  S.panel._autoI2i = false;
  panelChanged();
  setTab('gen');
  toast(prov ? '已填入历史参数，可直接再次生成' : '原服务商已删除，已填入其余参数，请重新选择服务商', prov ? 'ok' : 'warn');
  return true;
}

export function applyHistoryToPanel(entry) {
  if (!entry) return;
  const prov = providerById(entry.providerId);
  S.panel.prompt = entry.prompt || '';
  S.panel.negative = entry.negativePrompt || '';
  S.panel.mode = entry.mode === 'i2i' ? 'i2i' : 't2i';
  S.panel.refs = [...(entry.references || [])];
  S.panel.refRoles = [...(entry.refRoles || [])];
  S.panel.ratio = entry.ratio || '1:1';
  S.panel.resolution = entry.resolution || '1K';
  S.panel.quality = entry.quality || '';
  S.panel.n = entry.n || 1;
  S.panel.category = entry.category || 'char';
  S.panel.extra = entry.extra ? JSON.stringify(entry.extra) : '';
  if (prov) {
    S.panel.providerId = prov.id;
    const enabled = new Set(enabledModels(prov).map((m) => m.id));
    S.panel.models = (entry.models || []).filter((id) => enabled.has(id));
  }
  S.panel._autoI2i = false;
  if (!prov) {
    // keep current provider/models if any; user only has to re-pick provider
  }
  panelChanged();
  setTab('gen');
  if (!prov) toast('原服务商已删除：已填入提示词 / 参考图 / 参数，请重新选择服务商与模型', 'warn');
  else if (!selectedPanelModels().length) toast('原模型已停用：请重新勾选模型（其余参数已填入）', 'warn');
  else toast('已复用历史参数', 'ok');
}

/* ----------------------------- views / tabs ----------------------------- */
export function setTab(tab) {
  if (!['gen', 'tasks', 'history'].includes(tab)) return;
  S.ui.tab = tab;
  savePrefs();
  emit('tab', tab);
}
export function setView(view) {
  S.view = view;
  emit('view', view);
}
export function goCanvas() { setView({ type: 'canvas', category: null }); }

/* ------------------------------ tasks ------------------------------ */
export function upsertTask(task) {
  if (!task || !task.id) return;
  const i = S.tasks.findIndex((t) => t.id === task.id);
  if (i >= 0) S.tasks[i] = task; else S.tasks.push(task);
  if (S.tasks.length > 400) S.tasks.splice(0, S.tasks.length - 400);
  emit('task', task);
}
export function removeTask(id) {
  const i = S.tasks.findIndex((t) => t.id === id);
  if (i >= 0) { S.tasks.splice(i, 1); emit('task-removed', { id }); }
}
export function upsertAsset(asset) {
  if (!asset || !asset.id) return;
  const i = S.assets.findIndex((a) => a.id === asset.id);
  if (i >= 0) S.assets[i] = asset; else S.assets.push(asset);
  emit('asset', asset);
}
export function removeAssetLocal(id) {
  S.assets = S.assets.filter((a) => a.id !== id);
  S.panel.refRoles = S.panel.refRoles.filter((_,i)=>S.panel.refs[i]!==id);
  S.panel.refs = S.panel.refs.filter((x) => x !== id);
  if (!S.panel.refs.length && S.panel.mode === 'i2i') { S.panel.mode = 't2i'; S.panel._autoI2i = false; }
  S.compareIds = S.compareIds.filter((x) => x !== id);
  S.selNodes = new Set([...S.selNodes].filter((nid) => {
    const n = S.canvas && S.canvas.nodes.find((x) => x.id === nid);
    return n && !(n.type === 'image' && n.assetId === id);
  }));
  emit('asset-removed', { id });
  emit('assets');
}
export function pushLog(entry) {
  S.logs.push(entry);
  if (S.logs.length > 300) S.logs.splice(0, S.logs.length - 300);
  emit('log', entry);
}
export function pushHistory(entry) {
  if (!entry || !entry.id) return;
  const i = S.promptHistory.findIndex((h) => h.id === entry.id);
  if (i >= 0) S.promptHistory[i] = entry; else S.promptHistory.push(entry);
  if (S.promptHistory.length > 600) S.promptHistory.splice(0, S.promptHistory.length - 600);
  emit('history', entry);
}

/* --------------------------- submit generation --------------------------- */
export async function submitJobs(jobs) {
  if (!jobs || !jobs.length) throw new Error('没有可提交的任务');
  for (const job of jobs) {
    if (providerById(job.providerId)?.type !== 'mock') {
      if (!S.server.billingGuard) throw new Error('请重启工作台服务并刷新，旧版服务未启用防重保护');
      job.maxRetries = 0;
    }
    if (!job.refRoles && job.refs) job.refRoles = job.refs.map(id=>S.panel.refRoles[S.panel.refs.indexOf(id)] || '');
  }
  const payload = { requestId: crypto.randomUUID(), projectId: S.projectId, canvasId: S.canvasId, jobs };
  const res = await api('/api/tasks', { method: 'POST', body: payload });
  for (const t of res.tasks || []) upsertTask(t);
  for (const h of res.historyEntries || []) pushHistory(h);
  setTab('tasks');
  const total = (res.tasks || []).reduce((a, t) => a + t.n, 0);
  toast(`已提交 ${res.tasks.length} 个任务，共 ${total} 张 · 结果将自动落盘`, 'ok');
  return res;
}

/* ------------------------------- imports ------------------------------- */
export function fileKind(f) {
  if (/^video\//.test(f.type) || /\.(mp4|webm|mov|m4v|mkv)$/i.test(f.name)) return 'video';
  if (/^audio\//.test(f.type) || /\.(mp3|wav|aac|m4a|flac|ogg|opus)$/i.test(f.name)) return 'audio';
  if (/^text\//.test(f.type) || /\.(txt|md)$/i.test(f.name)) return 'text';
  return 'image';
}

export async function importFiles(files, { category = null, kind = null, projectId = S.projectId } = {}) {
  const arr = Array.from(files || []);
  const out = [];
  let failed = 0;
  for (const f of arr) {
    const media = kind || fileKind(f);
    try {
      const limit = media === 'video' ? 220 : media === 'text' ? 1 : 60;
      if (f.size > limit * 1024 * 1024) throw new Error(`文件超过 ${limit}MB 上限`);
      const defaultCategory = mediaCategories(projectId).find((c) => c.media === media)?.id || 'char';
      const dataUrl = await readFileAsDataURL(f);
      const res = await api('/api/assets/import', {
        method: 'POST',
        body: { projectId, category: category || defaultCategory, kind: media, filename: f.name, dataUrl },
      });
      if (res.asset) { upsertAsset(res.asset); out.push(res.asset); }
    } catch (e) {
      failed++;
      toast(`导入 ${f.name} 失败：${e.message}`, 'error', 5000);
    }
  }
  if (out.length) toast(`已导入 ${out.length} 个素材（原文件已保存）${failed ? `，失败 ${failed} 个` : ''}`, failed ? 'warn' : 'ok');
  return out;
}

/* ---------------------------- projects / canvases ---------------------------- */
export function selectProject(id, { keepView = false } = {}) {
  const p = projectById(id);
  if (!p) return;
  S.projectId = id;
  S.view = keepView ? S.view : { type: 'canvas', category: null };
  S.compareIds = [];
  if (S.panel.refs.length) { S.panel.refs = []; if (S.panel.mode === 'i2i') S.panel.mode = 't2i'; normalizePanel(); savePrefs(); emit('panel'); }
  const first = S.canvases.filter((c) => c.projectId === id).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))[0];
  if (first) openCanvas(first.id, { skipProjectSync: true });
  else { S.canvas = null; S.canvasId = null; savePrefs(); emit('canvas', null); }
  emit('project');
  emit('view', S.view);
  emit('compare');
}

export async function openCanvas(id, { skipProjectSync = false } = {}) {
  try {
    const res = await api(`/api/canvases/${id}`);
    S.canvas = res.canvas;
    S.canvasId = res.canvas.id;
    if (!skipProjectSync && res.canvas.projectId && res.canvas.projectId !== S.projectId) {
      S.projectId = res.canvas.projectId;
      emit('project');
    }
    S.selNodes = new Set();
    S.selEdge = null;
    savePrefs();
    emit('canvas', S.canvas);
    emit('sel');
  } catch (e) {
    toast('打开画布失败：' + e.message, 'error');
  }
}

export async function createCanvas(projectId, name) {
  const res = await api('/api/canvases', { method: 'POST', body: { projectId, name } });
  await refreshCanvases();
  return res.canvas;
}
export async function refreshCanvases() {
  const b = await api('/api/bootstrap');
  S.canvases = b.canvases;
  emit('canvases');
}

/* ------------------------------ bootstrap ------------------------------ */
let es = null;
let sseHadError = false;
let softRefreshing = false;

export async function bootstrap() {
  const data = await api('/api/bootstrap');
  applyBootstrap(data, true);
  await ensureCanvasLoaded();
  emit('bootstrap');
  openSSE();
  S.ready = true;
}

function applyBootstrap(data, first = false) {
  S.settings = data.settings || S.settings;
  S.providers = data.providers || [];
  S.projects = data.projects || [];
  S.baseCategories = data.categories || [];
  S.categoriesByProject = data.categoriesByProject || {};
  S.canvases = data.canvases || [];
  S.assets = data.assets || [];
  S.tasks = data.tasks || [];
  S.promptHistory = data.promptHistory || [];
  S.logs = data.logs || [];
  S.server = data.server || {};
  if (!S.server.billingGuard) toast('请先关闭旧服务，重新运行 start.bat 并刷新。真实生图已暂停。','warn',10000);

  if (first) {
    const prefs = loadPrefs();
    if (prefs) {
      if (prefs.tab && ['gen', 'tasks', 'history'].includes(prefs.tab)) S.ui.tab = prefs.tab;
      if (prefs.panel && typeof prefs.panel === 'object') {
        for (const k of ['providerId', 'mode', 'ratio', 'resolution', 'quality', 'n', 'category', 'retries', 'extra', 'negative']) {
          if (prefs.panel[k] !== undefined) S.panel[k] = prefs.panel[k];
        }
      }
      if (prefs.projectId) S.projectId = prefs.projectId;
      if (prefs.canvasId) S.canvasId = prefs.canvasId;
    }
  }
  if (first && S.panel.mode === 'i2i' && !(S.panel.refs || []).length) S.panel.mode = 't2i';
  if (!projectById(S.projectId)) S.projectId = S.projects[0] ? S.projects[0].id : null;
  if (!providerById(S.panel.providerId)) S.panel.providerId = S.providers[0] ? S.providers[0].id : null;
  // choose canvas within project
  const projCanvases = S.canvases.filter((c) => c.projectId === S.projectId).sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  if (!projCanvases.some((c) => c.id === S.canvasId)) S.canvasId = projCanvases[0] ? projCanvases[0].id : null;
  if (!S.canvas || S.canvas.id !== S.canvasId) {
    // will be loaded by caller after bootstrap (see boot flow)
  }
  S.compareIds = S.compareIds.filter((id) => S.assets.some((a) => a.id === id && a.kind === 'image'));
  normalizePanel();
}

/** Called once after applyBootstrap to load the active canvas. */
export async function ensureCanvasLoaded() {
  if (S.canvasId) {
    if (!S.canvas || S.canvas.id !== S.canvasId) await openCanvas(S.canvasId, { skipProjectSync: true });
  } else if (S.projects[0]) {
    const first = S.canvases.find((c) => c.projectId === S.projects[0].id);
    if (first) { S.projectId = S.projects[0].id; await openCanvas(first.id, { skipProjectSync: true }); }
  }
}

async function softRefresh() {
  if (softRefreshing) return;
  softRefreshing = true;
  try {
    const prevCanvasId = S.canvasId;
    const data = await api('/api/bootstrap');
    applyBootstrap(data, false);
    if (S.canvasId && (S.canvasId !== prevCanvasId || !S.canvas)) { S.canvas = null; await ensureCanvasLoaded(); }
    else if (!S.canvasId) { S.canvas = null; emit('canvas', null); }
    emit('bootstrap');
    emit('compare');
  } catch (e) {
    console.error('soft refresh failed', e);
  } finally {
    softRefreshing = false;
  }
}
let softTimer = null;
function scheduleSoftRefresh() {
  if (softTimer) return;
  softTimer = setTimeout(() => { softTimer = null; softRefresh(); }, 120);
}

function openSSE() {
  if (es) { try { es.close(); } catch (e) { /* ignore */ } }
  es = new EventSource('/api/events');
  es.onopen = () => {
    if (sseHadError) { sseHadError = false; softRefresh(); }
  };
  es.onerror = () => { sseHadError = true; };
  const onEvt = (name, fn) => es.addEventListener(name, (e) => {
    let data; try { data = JSON.parse(e.data); } catch (err) { return; }
    try { fn(data); } catch (err) { console.error(`[sse:${name}]`, err); }
  });
  onEvt('task', (t) => upsertTask(t));
  onEvt('asset', (a) => upsertAsset(a));
  onEvt('asset-removed', (d) => { if (assetById(d.id)) removeAssetLocal(d.id); });
  onEvt('task-removed', (d) => removeTask(d.id));
  onEvt('tasks-removed', (d) => { (d.ids || []).forEach(removeTask); });
  onEvt('log', (l) => pushLog(l));
  onEvt('history', (h) => pushHistory(h));
  onEvt('refresh', () => scheduleSoftRefresh());
}

export { scheduleSoftRefresh, softRefresh as refreshBootstrap };
