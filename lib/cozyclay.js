'use strict';
/**
 * Optional 3D previs bridge for CozyClay (https://github.com/HaD0Yun/CozyClay, AGPL-3.0-or-later).
 * CozyClay is never bundled or imported as source: it runs as its own local process launched through
 * `npx cozyclay@4`, one scene module per workbench project under data/cozyclay/<projectId>/scene/.
 * This module only manages the process, imports exported MP4s, and captures preview frames.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const store = require('./store');
const { importAssetBuffer, validateAssetCategory } = require('./assetimport');
const { HttpError, snippet } = require('./util');

const PACKAGE = 'cozyclay@4';
const START_TIMEOUT_MS = 180000;
const CLI_TIMEOUT_MS = 30000;
const CAPTURE_TIMEOUT_MS = 30000;

let DATA_ROOT = null;
const sessions = new Map(); // projectId -> { child, port, url, version, startedAt }
const pendingStarts = new Map(); // projectId -> Promise

function init(dataDir) {
  DATA_ROOT = path.join(dataDir, 'cozyclay');
}
function ensureInit() {
  if (!DATA_ROOT) DATA_ROOT = path.join(store.getPaths().dataDir, 'cozyclay');
}
function enabled() {
  const s = store.getDb() && store.getDb().settings;
  return !s || !s.cozyclay || s.cozyclay.enabled !== false;
}
function requireEnabled() {
  if (!enabled()) throw new HttpError(400, '3D 预演已在「设置 → 通用与存储」中关闭，请先开启');
}
function requireProject(projectId) {
  const d = store.getDb();
  const p = d && d.projects.find((x) => x.id === projectId);
  if (!p) throw new HttpError(404, '项目不存在');
  return p;
}
function safeId(id) {
  return String(id || 'project').replace(/[^a-zA-Z0-9_-]/g, '') || 'project';
}
function projectDir(projectId) {
  ensureInit();
  return path.join(DATA_ROOT, safeId(projectId));
}
function sceneDir(projectId) { return path.join(projectDir(projectId), 'scene'); }
function sceneFile(projectId) { return path.join(sceneDir(projectId), 'content.js'); }
function exportsDir(projectId) { return path.join(sceneDir(projectId), 'exports'); }
function capturesDir(projectId) { return path.join(projectDir(projectId), 'captures'); }
function sceneDirRel(projectId) {
  const dataDir = store.getPaths().dataDir;
  return path.relative(dataDir, sceneDir(projectId)).split(path.sep).join('/');
}

/* ------------------------------ process helpers ------------------------------ */
// Prefer `node <npm>/bin/npx-cli.js` so Windows paths with spaces/Chinese characters never go through a shell.
function npxSpawnSpec(args) {
  const candidates = [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js')];
  if (process.env.npm_execpath) candidates.push(path.join(path.dirname(process.env.npm_execpath), 'npx-cli.js'));
  for (const c of candidates) {
    if (fs.existsSync(c)) return { command: process.execPath, args: [c, ...args], shell: false };
  }
  if (process.platform === 'win32') return { command: 'npx.cmd', args, shell: true };
  return { command: 'npx', args, shell: false };
}

function childEnv(extra = {}) {
  return { ...process.env, COZYCLAY_TELEMETRY: '0', ...extra };
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { child.kill('SIGTERM'); }
    }
  } catch (e) { /* best effort */ }
  try { if (child.exitCode === null) child.kill(); } catch (e) { /* ignore */ }
}

function cleanErr(text) {
  return String(text || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    .filter((line) => !/NODE_TLS_REJECT_UNAUTHORIZED|trace-warnings|^\(node:\d+\)/.test(line))
    .join(' | ');
}

function parseLastJson(text) {
  const lines = String(text || '').trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const j = JSON.parse(lines[i]); if (j && typeof j === 'object') return j; } catch (e) { /* keep looking */ }
  }
  return null;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function runCli(args, { timeout = CLI_TIMEOUT_MS, cwd = null } = {}) {
  return new Promise((resolve) => {
    const spec = npxSpawnSpec(args);
    let child;
    try {
      child = spawn(spec.command, spec.args, {
        cwd: cwd || undefined,
        env: childEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: spec.shell,
        detached: process.platform !== 'win32',
      });
    } catch (e) {
      resolve({ code: -1, stdout: '', stderr: e.message, timedOut: false });
      return;
    }
    let stdout = ''; let stderr = ''; let timedOut = false;
    child.stdout.on('data', (d) => { stdout = (stdout + d.toString()).slice(-20000); });
    child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-8000); });
    const timer = setTimeout(() => { timedOut = true; killChild(child); }, timeout);
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: stderr + '\n' + e.message, timedOut }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code == null ? -1 : code, stdout, stderr, timedOut }); });
  });
}

async function ensureScene(projectId) {
  fs.mkdirSync(sceneDir(projectId), { recursive: true });
  const f = sceneFile(projectId);
  if (fs.existsSync(f)) return f;
  const r = await runCli(['-y', PACKAGE, 'scene', 'init', '--file', f], { timeout: 90000, cwd: sceneDir(projectId) });
  if (!fs.existsSync(f)) {
    const why = cleanErr(r.stderr || r.stdout) || `退出码 ${r.code}`;
    throw new HttpError(502, `初始化 3D 场景失败：${snippet(why, 300)}`);
  }
  return f;
}

/* ------------------------------ start / status ------------------------------ */
async function doStart(projectId) {
  const f = await ensureScene(projectId);
  const port = await freePort();
  const spec = npxSpawnSpec(['-y', PACKAGE, '--file', f, '--port', String(port), '--no-open', '--no-star', '--no-update-check']);
  let child;
  try {
    child = spawn(spec.command, spec.args, {
      cwd: sceneDir(projectId),
      env: childEnv({ COZYCLAY_DESKTOP: '1' }),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: spec.shell,
      detached: process.platform !== 'win32',
    });
  } catch (e) {
    throw new HttpError(500, `无法启动 npx：${e.message}。请确认已安装 Node.js ≥ 22.19（含 npm/npx）`);
  }
  let errTail = '';
  let lineBuf = '';
  let readyInfo = null;
  const ready = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const tail = () => cleanErr(errTail);
    const timer = setTimeout(() => {
      finish(reject, new HttpError(504, '启动 3D 预演超时：首次使用需通过 npx 下载 cozyclay@4（约 4MB），请检查网络后重试' + (tail() ? `（${snippet(tail(), 220)}）` : '')));
    }, START_TIMEOUT_MS);
    const onLine = (line) => {
      const t = line.trim();
      if (!t) return;
      try {
        const j = JSON.parse(t);
        if (j && j.cozyclay === 'ready' && j.url) { readyInfo = j; finish(resolve, j); return; }
      } catch (e) { /* human log line */ }
      const m = /CozyClay is running at (http:\/\/127\.0\.0\.1:\d+\/scene\/)/.exec(t);
      if (m) { if (!readyInfo) readyInfo = { url: m[1] }; finish(resolve, readyInfo); }
    };
    child.stdout.on('data', (d) => {
      lineBuf += d.toString();
      let i;
      while ((i = lineBuf.indexOf('\n')) >= 0) { const line = lineBuf.slice(0, i); lineBuf = lineBuf.slice(i + 1); onLine(line); }
    });
    child.stderr.on('data', (d) => { errTail = (errTail + d.toString()).slice(-8000); });
    child.on('error', (e) => {
      finish(reject, new HttpError(500, `无法启动 3D 预演：${e.message}。请确认已安装 Node.js ≥ 22.19（含 npm/npx）`));
    });
    child.on('exit', (code) => {
      finish(reject, new HttpError(502, `CozyClay 启动失败（退出码 ${code}）` + (tail() ? `：${snippet(tail(), 300)}` : '')));
    });
  });
  try {
    const j = await ready;
    const session = {
      child, port, url: (j && j.url) || `http://127.0.0.1:${port}/scene/`,
      version: (j && j.version) || null, startedAt: Date.now(),
    };
    sessions.set(projectId, session);
    child.on('exit', () => { if (sessions.get(projectId) === session) sessions.delete(projectId); });
    child.on('error', () => { if (sessions.get(projectId) === session) sessions.delete(projectId); });
    store.addLog('info', 'cozyclay', `启动 3D 预演（CozyClay ${session.version || '4.x'}）→ ${session.url}`);
    return session;
  } catch (e) {
    killChild(child);
    throw e;
  }
}

async function start(projectId) {
  requireEnabled();
  requireProject(projectId);
  const cur = sessions.get(projectId);
  if (cur && cur.child && cur.child.exitCode === null && !cur.child.killed) return publicSession(projectId, cur);
  if (pendingStarts.has(projectId)) return pendingStarts.get(projectId);
  const p = doStart(projectId)
    .then(() => { pendingStarts.delete(projectId); return publicStatus(projectId); })
    .catch((e) => { pendingStarts.delete(projectId); throw e; });
  pendingStarts.set(projectId, p);
  return p;
}

function listExports(projectId) {
  let names = [];
  try { names = fs.readdirSync(exportsDir(projectId)).filter((n) => /\.mp4$/i.test(n)); } catch (e) { /* no exports yet */ }
  const out = [];
  for (const file of names) {
    try {
      const st = fs.statSync(path.join(exportsDir(projectId), file));
      if (st.isFile()) out.push({ file, size: st.size, mtimeMs: Math.round(st.mtimeMs) });
    } catch (e) { /* ignore vanished file */ }
  }
  out.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
  return out;
}

function findImportedExport(projectId, ex) {
  return store.getDb().assets.find((a) => a.projectId === projectId && a.cozyclay && a.cozyclay.kind === 'export'
    && a.cozyclay.file === ex.file && a.cozyclay.size === ex.size && a.cozyclay.mtimeMs === ex.mtimeMs) || null;
}

function latestExportInfo(projectId) {
  const top = listExports(projectId)[0];
  if (!top) return null;
  const existing = findImportedExport(projectId, top);
  return { ...top, imported: !!existing, assetId: existing ? existing.id : null };
}

function publicSession(projectId, session) {
  return {
    enabled: enabled(), running: true, starting: false, url: session.url, port: session.port,
    version: session.version, sceneDir: sceneDirRel(projectId), latestExport: latestExportInfo(projectId),
  };
}

function publicStatus(projectId) {
  const cur = sessions.get(projectId);
  const alive = !!(cur && cur.child && cur.child.exitCode === null && !cur.child.killed);
  return {
    enabled: enabled(),
    running: alive,
    starting: pendingStarts.has(projectId),
    url: alive ? cur.url : null,
    port: alive ? cur.port : null,
    version: alive ? cur.version : null,
    sceneDir: sceneDirRel(projectId),
    sceneExists: fs.existsSync(sceneFile(projectId)),
    latestExport: latestExportInfo(projectId),
  };
}

/* ------------------------------ exports / captures ------------------------------ */
function stamp(ms = Date.now()) {
  const d = new Date(ms); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

async function importLatestExport({ projectId, category = null } = {}) {
  requireEnabled();
  requireProject(projectId);
  if (category) validateAssetCategory(projectId, category, 'video');
  const top = listExports(projectId)[0];
  if (!top) throw new HttpError(404, '还没有找到 3D 预演导出：请先在 CozyClay 编辑器里导出 MP4（File › Export）后再试');
  const existing = findImportedExport(projectId, top);
  if (existing) return { asset: existing, existed: true, file: top.file };
  if (top.size > 500 * 1024 * 1024) throw new HttpError(400, '预演导出视频超过 512MB 上限');
  let buf;
  try { buf = fs.readFileSync(path.join(exportsDir(projectId), top.file)); }
  catch (e) { throw new HttpError(500, `读取导出视频失败：${e.message}`); }
  const asset = importAssetBuffer({
    projectId, buf, rawName: top.file, kindHint: 'video',
    category: category || null, source: 'upload', origin: 'cozyclay',
    title: `3D 预演导出 · ${stamp(top.mtimeMs)}`,
    extra: { cozyclay: { kind: 'export', file: top.file, size: top.size, mtimeMs: top.mtimeMs } },
    logMessage: `导入 CozyClay 预演导出 ${top.file}（${(top.size / 1024).toFixed(1)}KB，校验通过）`,
  });
  return { asset, existed: false, file: top.file };
}

async function captureFrame({ projectId, frame = null, category = null } = {}) {
  requireEnabled();
  requireProject(projectId);
  const cur = sessions.get(projectId);
  if (!cur || !cur.child || cur.child.exitCode !== null || cur.child.killed) {
    throw new HttpError(409, '请先点击「3D 预演」启动，并在新标签页打开 CozyClay 编辑器，再截取当前帧');
  }
  fs.mkdirSync(capturesDir(projectId), { recursive: true });
  const target = path.join(capturesDir(projectId), `shot-${Date.now()}-${Math.floor(Math.random() * 1e6)}.jpg`);
  const args = ['-y', PACKAGE, 'scene', 'capture', '--file', sceneFile(projectId), '--port', String(cur.port), '--out', target];
  const f = Number.isInteger(frame) && frame >= 0 ? frame : null;
  if (f != null) args.push('--frame', String(f));
  const r = await runCli(args, { timeout: CAPTURE_TIMEOUT_MS, cwd: projectDir(projectId) });
  const result = parseLastJson(r.stdout);
  const rawMsg = (result && (result.error || (result.preview && result.preview.captureError))) || cleanErr(r.stderr || r.stdout);
  if (r.timedOut || r.code !== 0 || !result || rawMsg || !fs.existsSync(target)) {
    try { fs.rmSync(target, { force: true }); } catch (e) { /* ignore */ }
    const msg = r.timedOut ? '截帧超时：请在 CozyClay 编辑器里确认预览已加载后再试' : (rawMsg || '截帧失败');
    if (/open http|connected|before requesting|still updating|editor/i.test(msg)) {
      throw new HttpError(409, '还没有连接到打开的 CozyClay 编辑器标签页：请先在 3D 预演页面里停在想要的画面，再点截帧');
    }
    throw new HttpError(502, `截取当前帧失败：${snippet(msg, 300)}`);
  }
  const buf = fs.readFileSync(target);
  try {
    const asset = importAssetBuffer({
      projectId, buf, rawName: path.basename(target), kindHint: 'image',
      category: category || 'storyboard', source: 'upload', origin: 'cozyclay',
      title: `3D 预演截帧 · ${stamp()}${f != null ? ` · f${f}` : ''}`,
      extra: { cozyclay: { kind: 'capture', frame: f, capturedAt: Date.now() } },
      logMessage: `导入 CozyClay 预演截帧（${(buf.length / 1024).toFixed(1)}KB，校验通过）`,
    });
    try { fs.rmSync(target, { force: true }); } catch (e) { /* ignore */ }
    return { asset, file: result.out || target };
  } catch (e) {
    try { fs.rmSync(target, { force: true }); } catch (_) { /* ignore */ }
    throw e;
  }
}

/* ------------------------------ lifecycle ------------------------------ */
function stopProject(projectId) {
  const session = sessions.get(projectId);
  if (session) {
    killChild(session.child);
    sessions.delete(projectId);
  }
}
function removeProject(projectId) {
  stopProject(projectId);
  try { fs.rmSync(projectDir(projectId), { recursive: true, force: true }); } catch (e) { /* ignore */ }
}
function shutdown() {
  for (const [projectId, session] of Array.from(sessions.entries())) {
    killChild(session.child);
    sessions.delete(projectId);
  }
}

function status(projectId) {
  const pid = projectId || (store.getDb().projects[0] && store.getDb().projects[0].id);
  requireProject(pid);
  return publicStatus(pid);
}

module.exports = {
  init, enabled, status, start, stopProject, removeProject, shutdown,
  importLatestExport, captureFrame,
  // exported for tests / reuse
  _internal: { listExports, sceneDirRel, safeId, parseLastJson },
};
