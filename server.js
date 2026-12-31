'use strict';
/**
 * 画布工坊 — local image workbench server.
 * Zero npm dependencies: Node >= 22 built-ins only (http, fs, fetch/FormData, zlib, crypto).
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const store = require('./lib/store');
const events = require('./lib/events');
const providers = require('./lib/providers');
const queue = require('./lib/queue');
const mock = require('./lib/mock');
const { inspectImage, inspectVideo, inspectAudio, inspectText } = require('./lib/imagecheck');
const { HttpError, uid, sha256, normalizeBaseUrl, MIME_BY_EXT, snippet } = require('./lib/util');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const VERSION = '1.1.0';
const STARTED_AT = Date.now();

/* ------------------------------ cli / env ------------------------------ */
function argValue(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
let PORT = Number(argValue('--port') || process.env.PORT || 17860);
const DATA_DIR = path.resolve(argValue('--data') || process.env.WB_DATA_DIR || path.join(ROOT, 'data'));
function baseUrl() { return `http://127.0.0.1:${PORT}`; }

/* ------------------------------ http helpers ------------------------------ */
function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, `请求体过大（上限 ${Math.round(limit / 1048576)}MB）`));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

async function readJson(req, limit = 2 * 1024 * 1024) {
  const raw = await readRaw(req, limit);
  if (!raw.length) return {};
  try {
    const j = JSON.parse(raw.toString('utf8'));
    if (j === null || typeof j !== 'object') throw new Error('not an object');
    return j;
  } catch (e) {
    throw new HttpError(400, '请求体不是合法的 JSON 对象');
  }
}

function serveFile(req, res, absPath, { immutable = false, download = null } = {}) {
  fs.stat(absPath, (err, stat) => {
    if (err || !stat.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    const ext = path.extname(absPath).toLowerCase();
    const type = MIME_BY_EXT[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': type,
      'Accept-Ranges': 'bytes',
      'Cache-Control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
      'Last-Modified': stat.mtime.toUTCString(),
      'X-Content-Type-Options': 'nosniff',
    };
    if (download) headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(download)}`;
    const total = stat.size;
    const range = req.headers.range;
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (!m || (m[1] === '' && m[2] === '')) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      let start; let end;
      if (m[1] === '') { start = Math.max(0, total - Number(m[2])); end = total - 1; }
      else { start = Number(m[1]); end = m[2] === '' ? total - 1 : Math.min(total - 1, Number(m[2])); }
      if (start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, 'Content-Range': `bytes ${start}-${end}/${total}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(absPath, { start, end }).pipe(res);
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': total });
      if (req.method === 'HEAD') return res.end();
      fs.createReadStream(absPath).pipe(res);
    }
  });
}

function safeJoin(root, rel) {
  const p = path.resolve(root, '.' + path.sep + rel);
  if (p !== root && !p.startsWith(root + path.sep)) return null;
  return p;
}

/* ------------------------------ domain helpers ------------------------------ */
function sanitizeProvider(body, existing) {
  const d = store.getDb();
  const cur = existing || {};
  const type = body.type === 'mock' || cur.type === 'mock' ? 'mock' : 'openai';
  const p = {
    id: cur.id || uid('p'),
    name: String(body.name != null ? body.name : (cur.name || (type === 'mock' ? '本地演示（模拟）' : '新服务商'))).trim().slice(0, 60) || '未命名服务商',
    type,
    baseUrl: type === 'mock' ? `${baseUrl()}/mock/v1` : '',
    apiKey: String(body.apiKey != null ? body.apiKey : (cur.apiKey || '')).trim().slice(0, 500),
    concurrency: Math.max(1, Math.min(16, Math.round(Number(body.concurrency != null ? body.concurrency : (cur.concurrency || 2))) || 2)),
    pricePerImage: null,
    models: [],
    createdAt: cur.createdAt || Date.now(),
    updatedAt: Date.now(),
    modelsFetchedAt: cur.modelsFetchedAt || null,
  };
  if (type === 'mock') {
    p.apiKey = 'mock';
    p.models = body.models ? sanitizeModels(body.models) : (cur.models && cur.models.length ? cur.models : mock.MODELS);
  } else {
    const rawBase = body.baseUrl != null ? body.baseUrl : (cur.baseUrl || '');
    p.baseUrl = rawBase ? normalizeBaseUrl(rawBase) : '';
    if (cur.apiKey && cur.baseUrl !== p.baseUrl && !body.apiKey) throw new HttpError(400,'更改接口地址时请重新填写密钥');
    if (body.models != null) p.models = sanitizeModels(body.models);
    else if (cur.models) p.models = cur.models;
  }
  if (type !== 'mock' && p.apiKey) require('./lib/vault').protect(p.apiKey);
  const price = Object.hasOwn(body,'pricePerImage') ? body.pricePerImage : cur.pricePerImage;
  if (price !== null && price !== undefined && price !== '' && Number.isFinite(Number(price)) && Number(price) >= 0) {
    p.pricePerImage = Number(price);
  }
  return p;
}

function sanitizeModels(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list.slice(0, 800)) {
    if (!raw) continue;
    const id = String(typeof raw === 'string' ? raw : raw.id || '').trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    const caps = (raw && raw.capabilities) || {};
    out.push({
      id,
      label: raw && typeof raw === 'object' && raw.label ? String(raw.label).slice(0, 120) : '',
      capabilities: { t2i: caps.t2i !== undefined ? !!caps.t2i : true, i2i: !!caps.i2i },
      sizeMode: raw && raw.sizeMode === 'openai' ? 'openai' : 'flexible',
      enabled: raw.enabled !== false,
    });
  }
  return out;
}

function publicProvider({apiKey,...p}) { return {...p,hasApiKey:!!apiKey}; }
function bootstrapPayload(projectId) {
  const d = store.getDb();
  const paths = store.getPaths();
  return {
    settings: d.settings,
    providers: d.providers.map(publicProvider),
    projects: d.projects,
    categories: store.getCategories(projectId || d.projects[0]?.id),
    categoriesByProject: Object.fromEntries(d.projects.map((p) => [p.id, store.getCategories(p.id)])),
    canvases: d.canvases.map((c) => ({
      id: c.id, projectId: c.projectId, name: c.name, updatedAt: c.updatedAt,
      nodeCount: (c.nodes || []).length, edgeCount: (c.edges || []).length,
    })),
    assets: d.assets,
    tasks: d.tasks.slice(-150),
    promptHistory: d.promptHistory.slice(-300),
    logs: d.logs.slice(-200),
    server: {
      billingGuard: true, port: PORT, dataDir: paths.dataDir, filesDir: paths.filesDir, version: VERSION,
      mockBase: `${baseUrl()}/mock/v1`, startedAt: STARTED_AT, running: queue.runningCount(),
    },
  };
}

/* ------------------------------ route table ------------------------------ */
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const rx = new RegExp('^' + pattern.replace(/:[a-zA-Z]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$');
  routes.push({ method, rx, keys, handler });
}

route('GET', '/api/health', () => ({ ok: true, version: VERSION, uptime: Math.round((Date.now() - STARTED_AT) / 1000) }));
route('GET', '/api/bootstrap', (ctx) => bootstrapPayload(ctx.query.projectId));

route('PUT', '/api/settings', (ctx) => {
  const d = store.getDb();
  const b = ctx.body;
  if (b.concurrency != null) d.settings.concurrency = Math.max(1, Math.min(16, Math.round(Number(b.concurrency)) || 1));
  if (b.maxRetries != null) d.settings.maxRetries = Math.max(0, Math.min(10, Math.round(Number(b.maxRetries)) || 0));
  store.save();
  events.emit('refresh', { what: 'settings' });
  store.addLog('info', 'settings', `全局并发 ${d.settings.concurrency}，默认重试 ${d.settings.maxRetries}`);
  setImmediate(queue.pump);
  return { settings: d.settings };
});

/* ---------- providers ---------- */
route('POST', '/api/providers', (ctx) => {
  const d = store.getDb();
  if (ctx.body.type === 'mock') {
    const existing = d.providers.find((p) => p.type === 'mock');
    if (existing) return { provider: publicProvider(existing), existed: true };
  }
  const p = sanitizeProvider(ctx.body || {}, null);
  if (p.type === 'openai' && !p.baseUrl) throw new HttpError(400, '请填写 Base URL');
  // make sure ids are unique even after weird input
  p.id = uid('p');
  d.providers.push(p);
  store.save();
  events.emit('refresh', { what: 'providers' });
  store.addLog('info', 'provider', `添加服务商「${p.name}」(${p.type})`);
  return { provider: publicProvider(p) };
});

route('PUT', '/api/providers/:id', (ctx) => {
  const d = store.getDb();
  const i = d.providers.findIndex((p) => p.id === ctx.params.id);
  if (i < 0) throw new HttpError(404, '服务商不存在');
  const next = sanitizeProvider(ctx.body || {}, d.providers[i]);
  d.providers[i] = next;
  store.save();
  events.emit('refresh', { what: 'providers' });
  store.addLog('info', 'provider', `更新服务商「${next.name}」：启用模型 ${next.models.filter((m) => m.enabled).length}/${next.models.length}`);
  return { provider: publicProvider(next) };
});

route('DELETE', '/api/providers/:id', (ctx) => {
  const d = store.getDb();
  const i = d.providers.findIndex((p) => p.id === ctx.params.id);
  if (i < 0) throw new HttpError(404, '服务商不存在');
  const [removed] = d.providers.splice(i, 1);
  store.save();
  events.emit('refresh', { what: 'providers' });
  store.addLog('warn', 'provider', `删除服务商「${removed.name}」`);
  setImmediate(queue.pump);
  return { ok: true };
});

route('POST', '/api/providers/:id/pull-models', async (ctx) => {
  const d = store.getDb();
  const p = d.providers.find((x) => x.id === ctx.params.id);
  if (!p) throw new HttpError(404, '服务商不存在');
  if (p.type === 'mock') {
    return { models: mock.MODELS.map((m) => ({ id: m.id, imageLikely: true, capabilities: m.capabilities, sizeMode: m.sizeMode })), latencyMs: 1, total: mock.LISTED_IDS.length };
  }
  if (!p.baseUrl) throw new HttpError(400, '请先填写并保存 Base URL');
  try {
    const { ids, latencyMs } = await providers.pullModels(p);
    p.modelsFetchedAt = Date.now();
    store.save();
    const models = ids.map((id) => ({ id, ...providers.guessModel(id) }));
    store.addLog('info', 'provider', `拉取模型成功：${p.name} · ${ids.length} 个模型 · ${latencyMs}ms · 疑似图像模型 ${models.filter((m) => m.imageLikely).length} 个`);
    return { models, latencyMs, total: ids.length };
  } catch (e) {
    store.addLog('error', 'provider', `拉取模型失败：${p.name} · ${e.message}`);
    throw new HttpError(502, `拉取模型失败：${e.message}`, { bodySnippet: e.bodySnippet || '' });
  }
});

/* ---------- projects ---------- */
route('POST', '/api/projects', (ctx) => {
  const d = store.getDb();
  const name = String(ctx.body.name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, '项目名称不能为空');
  const project = { id: uid('prj'), name, customCategories: [], createdAt: Date.now() };
  const canvas = { id: uid('cv'), projectId: project.id, name: '主画布', nodes: [], edges: [], viewport: null, createdAt: Date.now(), updatedAt: Date.now() };
  d.projects.push(project);
  d.canvases.push(canvas);
  store.save();
  events.emit('refresh', { what: 'projects' });
  store.addLog('info', 'project', `新建项目「${name}」`);
  return { project, canvas: { id: canvas.id, projectId: canvas.projectId, name: canvas.name } };
});

route('PUT', '/api/projects/:id', (ctx) => {
  const d = store.getDb();
  const p = d.projects.find((x) => x.id === ctx.params.id);
  if (!p) throw new HttpError(404, '项目不存在');
  const name = String(ctx.body.name || '').trim().slice(0, 40);
  if (!name) throw new HttpError(400, '项目名称不能为空');
  p.name = name;
  store.save();
  events.emit('refresh', { what: 'projects' });
  return { project: p };
});

route('DELETE', '/api/projects/:id', (ctx) => {
  const d = store.getDb();
  if (d.projects.length <= 1) throw new HttpError(400, '至少保留一个项目');
  const p = d.projects.find((x) => x.id === ctx.params.id);
  if (!p) throw new HttpError(404, '项目不存在');
  const projAssets = d.assets.filter((a) => a.projectId === p.id);
  for (const a of projAssets) store.moveAssetFileToTrash(a);
  d.assets = d.assets.filter((a) => a.projectId !== p.id);
  d.tasks = d.tasks.filter((t) => t.projectId !== p.id);
  d.promptHistory = d.promptHistory.filter((h) => h.projectId !== p.id);
  d.canvases = d.canvases.filter((c) => c.projectId !== p.id);
  d.projects = d.projects.filter((x) => x.id !== p.id);
  store.save();
  events.emit('refresh', { what: 'all' });
  store.addLog('warn', 'project', `删除项目「${p.name}」及其 ${projAssets.length} 个资产（文件已移入 data/trash）`);
  return { ok: true };
});

/* ---------- project categories ---------- */
function categoryResponse(projectId, category) {
  events.emit('refresh', { what: 'categories', projectId });
  return { ok: true, category, categories: store.getCategories(projectId) };
}

route('POST', '/api/categories', (ctx) => {
  const { projectId, name, parentId } = ctx.body;
  return categoryResponse(projectId, store.createCategory(projectId, name, parentId));
});

route('PUT', '/api/categories/:id', (ctx) => {
  const { projectId, name } = ctx.body;
  return categoryResponse(projectId, store.renameCategory(projectId, ctx.params.id, name));
});

route('DELETE', '/api/categories/:id', (ctx) => {
  const d = store.getDb();
  const projectId = ctx.body.projectId ?? ctx.query.projectId;
  const project = d.projects.find((p) => p.id === projectId);
  if (!project) throw new HttpError(404, '项目不存在');
  const id = ctx.params.id;
  const categories = project.customCategories;
  const index = categories.findIndex((c) => c.id === id);
  if (index < 0) throw new HttpError(400, '只能删除本项目的自定义目录');
  const inCategory = (item) => item.projectId === projectId && item.category === id;
  if (categories.some((c) => c.parentId === id) || d.assets.some(inCategory)) {
    throw new HttpError(409, '目录包含子目录或资产，请先移出内容');
  }
  if (d.tasks.some((t) => inCategory(t) && ['queued', 'running'].includes(t.status))) {
    throw new HttpError(409, '目录仍有待完成的任务');
  }
  const [removed] = categories.splice(index, 1);
  for (const record of [...d.tasks, ...d.promptHistory]) {
    if (inCategory(record)) record.category = removed.parentId || 'char';
  }
  store.save();
  return categoryResponse(projectId, removed);
});

/* ---------- canvases ---------- */
route('POST', '/api/canvases', (ctx) => {
  const d = store.getDb();
  const projectId = ctx.body.projectId;
  if (!d.projects.some((p) => p.id === projectId)) throw new HttpError(400, '项目不存在');
  const name = String(ctx.body.name || '').trim().slice(0, 40) || '未命名画布';
  const c = { id: uid('cv'), projectId, name, nodes: [], edges: [], viewport: null, createdAt: Date.now(), updatedAt: Date.now() };
  d.canvases.push(c);
  store.save();
  events.emit('refresh', { what: 'canvases' });
  return { canvas: { id: c.id, projectId: c.projectId, name: c.name, nodes: [], edges: [], viewport: null } };
});

route('GET', '/api/canvases/:id', (ctx) => {
  const c = store.getDb().canvases.find((x) => x.id === ctx.params.id);
  if (!c) throw new HttpError(404, '画布不存在');
  return { canvas: c };
});

route('PUT', '/api/canvases/:id', (ctx) => {
  const d = store.getDb();
  const c = d.canvases.find((x) => x.id === ctx.params.id);
  if (!c) throw new HttpError(404, '画布不存在');
  const b = ctx.body;
  if (b.nodes != null) {
    if (!Array.isArray(b.nodes) || b.nodes.length > 5000) throw new HttpError(400, 'nodes 非法');
    c.nodes = b.nodes;
  }
  if (b.edges != null) {
    if (!Array.isArray(b.edges) || b.edges.length > 5000) throw new HttpError(400, 'edges 非法');
    c.edges = b.edges;
  }
  if (b.viewport != null && typeof b.viewport === 'object') {
    const k = Number(b.viewport.k); const x = Number(b.viewport.x); const y = Number(b.viewport.y);
    if ([k, x, y].every(Number.isFinite)) c.viewport = { k: Math.max(0.02, Math.min(16, k)), x, y };
  }
  if (typeof b.name === 'string' && b.name.trim()) c.name = b.name.trim().slice(0, 40);
  c.updatedAt = Date.now();
  if (JSON.stringify({ n: c.nodes, e: c.edges }).length > 8 * 1024 * 1024) throw new HttpError(413, '画布数据过大');
  store.save();
  return { ok: true, updatedAt: c.updatedAt };
});

route('DELETE', '/api/canvases/:id', (ctx) => {
  const d = store.getDb();
  const c = d.canvases.find((x) => x.id === ctx.params.id);
  if (!c) throw new HttpError(404, '画布不存在');
  if (d.canvases.filter((x) => x.projectId === c.projectId).length <= 1) throw new HttpError(400, '每个项目至少保留一个画布');
  d.canvases = d.canvases.filter((x) => x.id !== c.id);
  store.save();
  events.emit('refresh', { what: 'canvases' });
  return { ok: true };
});

/* ---------- assets ---------- */
route('GET', '/api/assets', (ctx) => {
  const d = store.getDb();
  let list = d.assets;
  if (ctx.query.projectId) list = list.filter((a) => a.projectId === ctx.query.projectId);
  if (ctx.query.category) list = list.filter((a) => a.category === ctx.query.category);
  return { assets: list };
});

function validateAssetCategory(projectId, categoryId, kind) {
  const category = store.getCategory(projectId, categoryId);
  if (!category || category.special) throw new HttpError(400, '目标项目中没有该素材目录');
  if ((category.media === 'video') !== (kind === 'video')) throw new HttpError(400, '素材类型与目标目录不匹配');
}

function parseDataUrl(dataUrl) {
  const s = String(dataUrl || '');
  const m = /^data:([^;,]*)(?:;charset=[^;,]+)?(;base64)?,([\s\S]*)$/i.exec(s);
  if (m) {
    if (m[2]) return Buffer.from(m[3].replace(/\s+/g, ''), 'base64');
    try { return Buffer.from(decodeURIComponent(m[3]), 'utf8'); }
    catch { throw new HttpError(400, '上传内容的 URL 编码无效'); }
  }
  const cleaned = s.replace(/\s+/g, '');
  if (cleaned && /^[A-Za-z0-9+/_-]+={0,2}$/.test(cleaned)) return Buffer.from(cleaned.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  return Buffer.alloc(0);
}

route('POST', '/api/assets/import', async (ctx) => {
  const d = store.getDb();
  const b = ctx.body;
  const projectId = b.projectId ?? d.projects[0]?.id;
  if (!d.projects.some((p) => p.id === projectId)) throw new HttpError(400, '目标项目不存在');
  const buf = parseDataUrl(b.dataUrl);
  if (!buf.length) throw new HttpError(400, '上传内容为空或不是合法的 Base64 数据');
  const rawName = String(b.filename || 'upload').slice(-255);
  const baseName = rawName.replace(/\.[^.]+$/, '') || 'upload';
  const validators = { image: inspectImage, audio: inspectAudio, video: inspectVideo, text: inspectText };
  if (b.kind && (typeof b.kind !== 'string' || !Object.hasOwn(validators, b.kind))) throw new HttpError(400, '不支持的素材类型');
  const candidates = b.kind ? [b.kind] : /\.(txt|md)$/i.test(rawName) ? ['text'] : ['image', 'audio', 'video'];
  let kind, chk;
  for (kind of candidates) {
    chk = validators[kind](buf, rawName);
    if (chk.ok) break;
  }
  if (!chk.ok) throw new HttpError(400, `文件校验失败：${chk.error}`);
  const category = b.category || (kind === 'video' ? 'video' : 'char');
  validateAssetCategory(projectId, category, kind);
  const id = uid('a');
  const filename = `${id}.${chk.ext}`;
  const relPath = store.writeAssetFile(projectId, filename, buf, kind);
  const asset = {
    id, projectId, category, kind, title: baseName.slice(0, 80), filename, relPath,
    mime: chk.mime, ext: chk.ext, bytes: buf.length, width: chk.width ?? null, height: chk.height ?? null, sha256: sha256(buf),
    validation: { format: chk.format || chk.ext, verified: chk.verified, warnings: chk.warnings || ['已校验文件头'], checkedAt: Date.now() },
    ...(kind === 'text' ? { text: chk.text } : {}),
    source: 'upload', origin: 'upload', originUrl: null, originalName: rawName,
    prompt: '', negativePrompt: '', revisedPrompt: null,
    providerId: null, providerName: null, model: null, mode: null, params: null,
    cost: null, costSource: null, currency: 'USD', durationMs: null, callDurationMs: null,
    taskId: null, batchId: null, createdAt: Date.now(), placedCanvasId: null,
  };
  const labels = { image: '图片', video: '视频', audio: '音频', text: '文本' };
  d.assets.push(asset);
  store.save();
  events.emit('asset', asset);
  store.addLog('info', 'asset', `导入${labels[kind]} ${asset.filename}（${(buf.length / 1024).toFixed(1)}KB，校验通过）`);
  return { asset };
});

route('PATCH', '/api/assets/:id', (ctx) => {
  const d = store.getDb();
  const a = d.assets.find((x) => x.id === ctx.params.id);
  if (!a) throw new HttpError(404, '资产不存在');
  const b = ctx.body;
  const projectId = b.projectId ?? a.projectId;
  const category = b.category ?? a.category;
  if (!d.projects.some((p) => p.id === projectId)) throw new HttpError(400, '目标项目不存在');
  validateAssetCategory(projectId, category, a.kind);
  if (b.title != null) a.title = String(b.title).slice(0, 120);
  a.projectId = projectId;
  a.category = category;
  store.save();
  events.emit('asset', a);
  return { asset: a };
});

route('DELETE', '/api/assets/:id', (ctx) => {
  const d = store.getDb();
  const i = d.assets.findIndex((x) => x.id === ctx.params.id);
  if (i < 0) throw new HttpError(404, '资产不存在');
  const [a] = d.assets.splice(i, 1);
  store.moveAssetFileToTrash(a);
  store.save();
  events.emit('asset-removed', { id: a.id });
  store.addLog('warn', 'asset', `删除资产 ${a.filename}（文件移入 data/trash）`);
  return { ok: true };
});

route('POST', '/api/assets/:id/placed', (ctx) => {
  const d = store.getDb();
  const a = d.assets.find((x) => x.id === ctx.params.id);
  if (!a) throw new HttpError(404, '资产不存在');
  const canvasId = ctx.body.canvasId || null;
  if (canvasId && !d.canvases.some((c) => c.id === canvasId)) throw new HttpError(400, '画布不存在');
  a.placedCanvasId = canvasId;
  store.save();
  return { ok: true };
});

/* ---------- tasks ---------- */
route('GET', '/api/tasks', (ctx) => {
  const d = store.getDb();
  const limit = Math.max(1, Math.min(400, Number(ctx.query.limit) || 100));
  return { tasks: d.tasks.slice(-limit) };
});
route('GET', '/api/tasks/:id', (ctx) => {
  const t = store.getDb().tasks.find((x) => x.id === ctx.params.id);
  if (!t) throw new HttpError(404, '任务不存在');
  return { task: t };
});
route('POST', '/api/tasks', (ctx) => {
  const b = ctx.body || {};
  const res = queue.enqueue({ requestId: b.requestId, projectId: b.projectId, canvasId: b.canvasId, jobs: b.jobs });
  return res;
});
route('POST', '/api/tasks/:id/retry', (ctx) => ({ task: queue.retryTask(ctx.params.id) }));
route('POST', '/api/tasks/:id/cancel', (ctx) => ({ task: queue.cancelTask(ctx.params.id) }));
route('DELETE', '/api/tasks/:id', (ctx) => queue.dismissTask(ctx.params.id));
route('POST', '/api/tasks/clear-finished', () => queue.clearFinished());

route('POST', '/api/history/clear', (ctx) => {
  const d = store.getDb();
  const projectId = ctx.body && ctx.body.projectId;
  const project = d.projects.find((p) => p.id === projectId);
  if (!project) throw new HttpError(400, '项目不存在');
  const before = d.promptHistory.length;
  d.promptHistory = d.promptHistory.filter((h) => h.projectId !== projectId);
  const removed = before - d.promptHistory.length;
  store.save();
  events.emit('refresh', { what: 'history' });
  store.addLog('info', 'history', `清空项目「${project.name}」的提示词历史 ${removed} 条`);
  return { removed };
});

route('DELETE', '/api/history/:id', (ctx) => {
  const d = store.getDb();
  const before = d.promptHistory.length;
  d.promptHistory = d.promptHistory.filter((h) => h.id !== ctx.params.id);
  if (d.promptHistory.length === before) throw new HttpError(404, '历史记录不存在');
  store.save();
  events.emit('refresh', { what: 'history' });
  return { ok: true };
});

route('GET', '/api/logs', (ctx) => {
  const limit = Math.max(1, Math.min(500, Number(ctx.query.limit) || 100));
  return { logs: store.getDb().logs.slice(-limit) };
});

/* ---------- mock provider endpoints ---------- */
route('GET', '/mock/v1/models', () => ({
  object: 'list',
  data: mock.MODELS.map((m) => ({ id: m.id, object: 'model', created: 0, owned_by: 'mock-demo' })),
}));

route('POST', '/mock/v1/images/generations', async (ctx) => {
  const res = ctx.res;
  try { await mock.handleGenerations(ctx.body || {}, res); } catch (e) { sendJson(res, 500, { error: { message: 'mock 内部错误: ' + e.message } }); }
});

route('POST', '/mock/v1/images/edits', async (ctx) => {
  const res = ctx.res;
  const raw = await readRaw(ctx.req, 200 * 1024 * 1024);
  try {
    const ct = ctx.req.headers['content-type'] || '';
    const r = new Request('http://mock.local/edits', { method: 'POST', headers: { 'content-type': ct }, body: raw });
    const form = await r.formData();
    const fields = {};
    const files = [];
    for (const [k, v] of form.entries()) {
      if (typeof v === 'string') { if (!(k in fields)) fields[k] = v; }
      else files.push({ name: v.name, type: v.type, size: v.size });
    }
    await mock.handleEdits(fields, files, res);
  } catch (e) {
    sendJson(res, 400, { error: { message: 'mock 无法解析 multipart 请求: ' + e.message } });
  }
});

route('GET', '/mock/files/:name', (ctx) => {
  const name = ctx.params.name.replace(/\.png$/i, '');
  mock.serveMockFile(name, ctx.res);
});

/* ------------------------------ request dispatch ------------------------------ */
async function handleApi(req, res, url) {
  const method = req.method === 'HEAD' ? 'GET' : req.method;
  const pathname = url.pathname;
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.rx.exec(pathname);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
    const ctx = { req, res, params, query: Object.fromEntries(url.searchParams), body: null };
    const needsBody = ['POST', 'PUT', 'PATCH'].includes(method) && !/^\/mock\/v1\/images\/edits/.test(pathname);
    try {
      if (needsBody || (method === 'DELETE' && pathname.startsWith('/api/categories/'))) {
        const limit = pathname === '/api/assets/import' ? 230 * 1024 * 1024 : 4 * 1024 * 1024;
        ctx.body = await readJson(req, limit);
      }
      const out = await r.handler(ctx);
      if (pathname.startsWith('/mock/')) return; // mock handlers write themselves
      if (out !== undefined && !res.writableEnded) sendJson(res, 200, out);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : (e.status && Number.isInteger(e.status) ? e.status : 500);
      const message = e.message || '服务器内部错误';
      if (status >= 500) {
        console.error('[api]', method, pathname, e);
        try { store.addLog('error', 'api', `${method} ${pathname} → ${status}: ${snipsp(e)}`); } catch (_) { /* ignore */ }
      }
      if (!res.writableEnded) {
        sendJson(res, status, { error: { message, ...(e instanceof HttpError && e.extra ? e.extra : {}) } });
      }
    }
    return;
  }
  sendJson(res, 404, { error: { message: `接口不存在: ${method} ${pathname}` } });
}
function snipsp(e) { return snippet(e && e.stack ? e.stack.split('\n').slice(0, 3).join(' | ') : String(e), 400); }

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); return res.end('bad request'); }
  const pathname = url.pathname;

  if (pathname === '/api/events' && req.method === 'GET') return events.subscribe(req, res);

  if (pathname.startsWith('/api/') || pathname.startsWith('/mock/')) {
    return handleApi(req, res, url);
  }

  // static: project media files
  if (pathname.startsWith('/files/') && (req.method === 'GET' || req.method === 'HEAD')) {
    let rel;
    try { rel = decodeURIComponent(pathname.slice('/files/'.length)); } catch (e) { res.writeHead(400); return res.end(); }
    const abs = safeJoin(store.getPaths().filesDir, rel);
    if (!abs) { res.writeHead(403); return res.end('forbidden'); }
    const dl = url.searchParams.get('download');
    return serveFile(req, res, abs, { immutable: true, download: dl ? dl.slice(0, 120) : null });
  }

  // static: frontend
  if (req.method === 'GET' || req.method === 'HEAD') {
    let rel = pathname === '/' ? '/index.html' : (pathname.startsWith('/static/') ? pathname.slice('/static'.length) : pathname);
    try { rel = decodeURIComponent(rel); } catch (e) { res.writeHead(400); return res.end(); }
    const abs = safeJoin(PUBLIC_DIR, rel);
    if (!abs) { res.writeHead(403); return res.end('forbidden'); }
    return serveFile(req, res, abs, { immutable: false });
  }

  res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Method Not Allowed');
});

/* ------------------------------ boot ------------------------------ */
server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n端口 ${PORT} 已被占用。请换一个端口：node server.js --port ${PORT + 1}\n`);
    process.exit(1);
  }
  console.error('[server] error', e);
  process.exit(1);
});

server.listen(PORT, '127.0.0.1', () => {
  store.init(DATA_DIR);
  queue.recover();
  const d = store.getDb();
  const addr = server.address();
  if (addr && addr.port) PORT = addr.port;
  console.log('');
  console.log('  ▸ 画布工坊 · 本地图片工作台已启动');
  console.log(`    地址    : ${baseUrl()}`);
  console.log(`    数据目录: ${DATA_DIR}`);
  console.log(`    资产    : ${d.assets.length} 个 · 任务 ${d.tasks.length} 个 · 服务商 ${d.providers.length} 个`);
  console.log('    仅监听 127.0.0.1，API Key 由 Windows 当前用户 DPAPI 保护');
  console.log('');
});

function shutdown() {
  try { store.flush(); } catch (e) { /* ignore */ }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 800).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('unhandledRejection', (e) => {
  console.error('[unhandledRejection]', e);
  try { store.addLog('error', 'process', '未处理的异步错误: ' + (e && e.message ? e.message : String(e))); } catch (_) { /* ignore */ }
});
