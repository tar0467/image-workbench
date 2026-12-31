'use strict';
const fs = require('fs');
const vault = require('./vault');
const path = require('path');
const { uid, HttpError } = require('./util');
const events = require('./events');

const CATEGORIES = [
  { id: 'char', name: '角色设定' },
  { id: 'action', name: '动作参考' },
  { id: 'scene', name: '场景设计' },
  { id: 'storyboard', name: '分镜图片' },
  { id: 'video', name: '视频素材', media: 'video' },
  { id: 'prompt', name: '提示词历史', special: true },
];
const MEDIA_CATEGORY_IDS = CATEGORIES.filter((c) => !c.special).map((c) => c.id);

const LIMITS = { logs: 500, tasks: 400, history: 600 };

let DATA_DIR = null;
let DB_FILE = null;
let FILES_DIR = null;
let db = null;
let saveTimer = null;
let dirty = false;

function defaultDb() {
  const now = Date.now();
  const pid = 'prj_rabbit';
  const cid = 'cv_main';
  return {
    version: 1,
    createdAt: now,
    settings: { concurrency: 2, maxRetries: 1, cozyclay: { enabled: true } },
    projects: [{ id: pid, name: '兔族少年', customCategories: [], categoryNames: {}, createdAt: now }],
    canvases: [{ id: cid, projectId: pid, name: '主画布', nodes: [], edges: [], viewport: null, createdAt: now, updatedAt: now }],
    providers: [],
    assets: [],
    tasks: [],
    promptHistory: [],
    logs: [],
  };
}

function init(dataDir) {
  DATA_DIR = dataDir;
  FILES_DIR = path.join(DATA_DIR, 'files');
  DB_FILE = path.join(DATA_DIR, 'db.json');
  fs.mkdirSync(path.join(FILES_DIR, 'originals'), { recursive: true });
  fs.mkdirSync(path.join(FILES_DIR, 'videos'), { recursive: true });
  fs.mkdirSync(path.join(DATA_DIR, 'trash'), { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (e) {
      const bak = `${DB_FILE}.broken-${Date.now()}`;
      fs.copyFileSync(DB_FILE, bak);
      throw new Error('数据库损坏，已停止启动，原文件未覆盖');
    }
    if (raw && typeof raw === 'object') {
      db = Object.assign(defaultDb(), raw);
      db.settings = Object.assign({ concurrency: 2, maxRetries: 1, cozyclay: { enabled: true } }, db.settings || {});
      db.settings.cozyclay = Object.assign({ enabled: true }, db.settings.cozyclay || {});
      // sanity: ensure arrays
      for (const k of ['projects', 'canvases', 'providers', 'assets', 'tasks', 'promptHistory', 'logs']) {
        if (!Array.isArray(db[k])) db[k] = [];
      }
    } else {
      db = defaultDb();
    }
  } else {
    db = defaultDb();
    saveNow();
  }
  let migrate = false;
  // Keep originals and generation/retry records accessible after folding old tabs into 角色设定.
  const retired = new Set(['turnaround', 'expression', 'outfit']);
  for (const records of [db.assets, db.tasks, db.promptHistory]) {
    for (const item of records) {
      if (retired.has(item?.category)) { item.category = 'char'; migrate = true; }
    }
  }
  for (const project of db.projects) {
    if (!Array.isArray(project.customCategories)) { project.customCategories = []; migrate = true; }
    if (!project.categoryNames || typeof project.categoryNames !== 'object' || Array.isArray(project.categoryNames)) { project.categoryNames = {}; migrate = true; }
  }
  for (const p of db.providers) {
    if (!vault.unlock(p) && p.apiKey && p.type !== 'mock') migrate = true;
    if (!db.sizePolicyV2) {
      for (const m of p.models || []) if (/^gpt-image-2/i.test(m.id)) m.sizeMode = 'flexible';
    }
  }
  if (migrate || !db.sizePolicyV2) { db.sizePolicyV2 = true; saveNow(); }
  return db;
}

// Built-in (default) categories can be renamed per project; the original CATEGORIES stay untouched.
function getCategories(projectId) {
  const project = db.projects.find((p) => p.id === projectId);
  const names = project?.categoryNames || {};
  const defaults = CATEGORIES.map((c) => (names[c.id] ? { ...c, name: names[c.id] } : c));
  return defaults.concat(project?.customCategories || []);
}

function getCategory(projectId, id) {
  return getCategories(projectId).find((c) => c.id === id) || null;
}

function isMediaCategory(projectId, id) {
  const category = getCategory(projectId, id);
  return !!category && !category.special;
}

// Top-level categories have depth 1. Missing, cyclic and invalid paths return 0.
function categoryDepth(projectId, id) {
  const categories = new Map(getCategories(projectId).map((c) => [c.id, c]));
  for (let depth = 1; depth <= 3; depth++) {
    const category = categories.get(id);
    if (!category) return 0;
    if (!category.parentId) return depth;
    id = category.parentId;
  }
  return 0;
}

function validateCategoryName(projectId, name, parentId, excludeId) {
  name = typeof name === 'string' ? name.trim() : '';
  if (!name || name.length > 40 || /[\x00-\x1f]/.test(name)) throw new HttpError(400, '请输入 1 至 40 个字符的目录名称');
  if (getCategories(projectId).some((c) => c.id !== excludeId && (c.parentId || null) === parentId && c.name.toLowerCase() === name.toLowerCase())) {
    throw new HttpError(409, '同级目录名称已存在');
  }
  return name;
}

function renameCategory(projectId, id, name) {
  const project = db.projects.find((p) => p.id === projectId);
  if (!project) throw new HttpError(404, '项目不存在');
  const category = getCategory(projectId, id);
  if (!category) throw new HttpError(404, '目录不存在');
  if (category.special) throw new HttpError(400, '该内置节点不可重命名');
  const next = validateCategoryName(projectId, name, category.parentId || null, id);
  if (category.custom) {
    category.name = next;
  } else {
    project.categoryNames = project.categoryNames || {};
    const original = CATEGORIES.find((c) => c.id === id)?.name;
    if (next === original) delete project.categoryNames[id];
    else project.categoryNames[id] = next;
  }
  save();
  return getCategory(projectId, id);
}

function createCategory(projectId, name, parentId = null) {
  const project = db.projects.find((p) => p.id === projectId);
  if (!project) throw new HttpError(404, '项目不存在');
  if (parentId === '') parentId = null;
  if (parentId !== null) {
    const depth = categoryDepth(projectId, parentId);
    if (!depth || !isMediaCategory(projectId, parentId)) throw new HttpError(400, '上级目录无效');
    if (depth >= 3) throw new HttpError(400, '目录最多支持三级');
  }
  name = validateCategoryName(projectId, name, parentId);
  const category = { id: uid('cat'), name, parentId, custom: true };
  if (getCategory(projectId, parentId)?.media === 'video') category.media = 'video';
  (project.customCategories ??= []).push(category);
  save();
  return category;
}

function saveNow() {
  if (!db || !DB_FILE) return;
  const tmp = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({...db,providers:db.providers.map(vault.forDisk)}));
  fs.renameSync(tmp, DB_FILE);
  dirty = false;
}

/** Coalesced persist — safe to call after every mutation. */
function save() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (dirty) {
      try { saveNow(); } catch (e) { console.error('[store] save failed:', e.message); }
    }
  }, 60);
  if (saveTimer.unref) saveTimer.unref();
}

function flush() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  if (dirty) { try { saveNow(); } catch (e) { console.error('[store] flush failed:', e.message); } }
}

function addLog(level, scope, message, extra) {
  const entry = { id: uid('log'), t: Date.now(), level, scope, message: String(message == null ? '' : message), extra: extra || undefined };
  db.logs.push(entry);
  if (db.logs.length > LIMITS.logs) db.logs.splice(0, db.logs.length - LIMITS.logs);
  events.emit('log', entry);
  return entry;
}

function pruneTasks() {
  if (db.tasks.length <= LIMITS.tasks) return;
  const over = db.tasks.length - LIMITS.tasks;
  let removed = 0;
  const keep = [];
  for (const t of db.tasks) {
    const finished = t.status === 'succeeded' || t.status === 'failed' || t.status === 'canceled' || t.status === 'partial';
    if (removed < over && finished) { removed++; continue; }
    keep.push(t);
  }
  db.tasks = keep;
}

function pruneHistory() {
  if (db.promptHistory.length > LIMITS.history) db.promptHistory.splice(0, db.promptHistory.length - LIMITS.history);
}

/* ------------------------------- files ------------------------------- */
function safeProjectDir(projectId) {
  return String(projectId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '');
}

function writeAssetFile(projectId, filename, buf, kind = 'image') {
  const sub = kind === 'video' ? 'videos' : path.join('originals', safeProjectDir(projectId));
  const dir = path.join(FILES_DIR, sub);
  fs.mkdirSync(dir, { recursive: true });
  const abs = path.join(dir, filename);
  fs.writeFileSync(abs, buf);
  return path.join(sub, filename).split(path.sep).join('/');
}

function assetAbsPath(asset) {
  return path.join(FILES_DIR, ...String(asset.relPath).split('/'));
}

function moveAssetFileToTrash(asset) {
  try {
    const abs = assetAbsPath(asset);
    if (fs.existsSync(abs)) {
      fs.mkdirSync(path.join(DATA_DIR, 'trash'), { recursive: true });
      fs.renameSync(abs, path.join(DATA_DIR, 'trash', `${asset.id}_${path.basename(abs)}`));
    }
  } catch (e) { /* best effort */ }
}

function getDb() { return db; }
function getPaths() { return { dataDir: DATA_DIR, filesDir: FILES_DIR, dbFile: DB_FILE }; }

module.exports = {
  CATEGORIES, MEDIA_CATEGORY_IDS, LIMITS,
  getCategories, getCategory, isMediaCategory, categoryDepth, createCategory, renameCategory,
  init, save, saveNow, flush, addLog, pruneTasks, pruneHistory,
  writeAssetFile, assetAbsPath, moveAssetFileToTrash, getDb, getPaths,
};
