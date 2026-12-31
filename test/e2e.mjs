// End-to-end + unit tests for image-workbench (zero deps, run with: node test/e2e.mjs)
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { inspectImage } = require(path.join(ROOT, 'lib/imagecheck.js'));
const { renderMockImage } = require(path.join(ROOT, 'lib/png.js'));
const { decodeBase64Image } = require(path.join(ROOT, 'lib/providers.js'));
const { sha256 } = require(path.join(ROOT, 'lib/util.js'));

const PORT = 17862;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA = path.join(os.tmpdir(), `wb-e2e-${process.pid}`);
let passed = 0;
const failures = [];
let child = null;

function ok(cond, name, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failures.push(name); console.log(`  ✗ ${name}${extra !== undefined ? ' → ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''}`); }
}
function section(t) { console.log(`\n== ${t} ==`); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function api(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* ignore */ }
  return { status: res.status, json, text };
}

function startServer() {
  return new Promise((resolve, reject) => {
    const out = [];
    child = spawn(process.execPath, ['server.js', '--port', String(PORT), '--data', DATA], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => out.push(String(d)));
    child.stderr.on('data', (d) => out.push(String(d)));
    child.on('exit', (code) => { if (code && code !== 0) reject(new Error('server exited ' + code + '\n' + out.join(''))); });
    (async () => {
      for (let i = 0; i < 80; i++) {
        try { const r = await fetch(BASE + '/api/health'); if (r.ok) return resolve(); } catch (e) { /* retry */ }
        await sleep(100);
      }
      reject(new Error('server did not start\n' + out.join('')));
    })();
  });
}
function stopServer(signal = 'SIGTERM') {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve();
    child.once('exit', () => resolve());
    child.kill(signal);
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) { /* ignore */ } resolve(); }, 3000);
  });
}
async function waitTask(id, timeoutMs = 30000) {
  const t0 = Date.now();
  for (;;) {
    const r = await api('GET', `/api/tasks/${id}`);
    const t = r.json && r.json.task;
    if (t && ['succeeded', 'failed', 'canceled', 'partial'].includes(t.status)) return t;
    if (Date.now() - t0 > timeoutMs) throw new Error('waitTask timeout ' + id + ' status=' + (t && t.status));
    await sleep(80);
  }
}

/* ============================== unit: imagecheck ============================== */
function unitImageCheck() {
  section('单元：图片校验 imagecheck');
  const png = renderMockImage({ width: 240, height: 160, prompt: 'test', seed: 'a' });
  let r = inspectImage(png);
  ok(r.ok && r.format === 'png' && r.width === 240 && r.height === 160 && r.verified === 'full', '合法 PNG 通过并读出尺寸 240×160', r);

  const corrupted = Buffer.from(png);
  corrupted[Math.floor(corrupted.length * 0.4)] ^= 0xff;
  r = inspectImage(corrupted);
  ok(!r.ok && /CRC|校验|解压|异常/.test(r.error), 'PNG 像素区被篡改 → 拒绝 (' + (r.error || '') + ')', r);

  r = inspectImage(png.subarray(0, Math.floor(png.length * 0.55)));
  ok(!r.ok, 'PNG 被截断 → 拒绝 (' + (r.error || '') + ')', r);

  r = inspectImage(Buffer.from('this is not an image at all, just plain text content'));
  ok(!r.ok && /文件头/.test(r.error), '纯文本伪装图片 → 拒绝 (' + (r.error || '') + ')', r);

  r = inspectImage(Buffer.concat([png.subarray(0, 8), Buffer.from('garbage-garbage-garbage-garbage-garbage-garbage')]));
  ok(!r.ok, '仅伪造 PNG 文件头 → 拒绝 (' + (r.error || '') + ')', r);

  // synthetic JPEG (structurally valid: SOI, SOF0, SOS, EOI)
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0xe0, 0x02, 0x80, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xda, 0x00, 0x0c, 0x03, 0x01, 0x00, 0x02, 0x11, 0x03, 0x11, 0x00, 0x3f, 0x00, 0x12, 0x34, 0x56,
    0xff, 0xd9,
  ]);
  r = inspectImage(jpeg);
  ok(r.ok && r.format === 'jpeg' && r.width === 640 && r.height === 480, '合法 JPEG 结构通过并读出 640×480', r);
  r = inspectImage(jpeg.subarray(0, jpeg.length - 2));
  ok(!r.ok && /EOI/.test(r.error), 'JPEG 缺少 EOI（截断）→ 拒绝 (' + (r.error || '') + ')', r);

  // synthetic WebP (VP8L lossless header)
  const w = 300, h = 200;
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  const vp8l = Buffer.alloc(5);
  vp8l[0] = 0x2f; vp8l.writeUInt32LE(bits >>> 0, 1);
  const chunk = Buffer.concat([Buffer.from('VP8L', 'latin1'), u32le(5), vp8l, Buffer.alloc(1)]);
  const riff = Buffer.concat([Buffer.from('RIFF', 'latin1'), u32le(4 + chunk.length), Buffer.from('WEBP', 'latin1'), chunk]);
  r = inspectImage(riff);
  ok(r.ok && r.format === 'webp' && r.width === 300 && r.height === 200, '合法 WebP(VP8L) 通过并读出 300×200', r);
  r = inspectImage(riff.subarray(0, riff.length - 6));
  ok(!r.ok, 'WebP 被截断 → 拒绝 (' + (r.error || '') + ')', r);

  // synthetic GIF
  const gif = Buffer.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x40, 0x01, 0xf0, 0x00, 0x80, 0x00, 0x00,
    0x00, 0x00, 0x00, 0xff, 0xff, 0xff,
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x40, 0x01, 0xf0, 0x00, 0x00,
    0x02, 0x02, 0x44, 0x01, 0x00,
    0x3b,
  ]);
  r = inspectImage(gif);
  ok(r.ok && r.format === 'gif' && r.width === 320 && r.height === 240, '合法 GIF 通过并读出 320×240', r);
  r = inspectImage(gif.subarray(0, gif.length - 1));
  ok(!r.ok, 'GIF 缺少结束标记 → 拒绝 (' + (r.error || '') + ')', r);

  // base64 helpers
  const b64 = png.toString('base64');
  ok(decodeBase64Image(b64).equals(png), 'Base64 解码与原图一致');
  ok(decodeBase64Image(`data:image/png;base64,${b64.slice(0, 40)}\n${b64.slice(40)}`).equals(png), 'Data URL 前缀 + 换行 Base64 正确解码');
}
function u32le(n) { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0, 0); return b; }

/* ================================== main ================================== */
async function main() {
  unitImageCheck();
  fs.rmSync(DATA, { recursive: true, force: true });
  await startServer();

  section('启动 / 默认项目结构');
  let boot = (await api('GET', '/api/bootstrap')).json;
  ok(boot.projects.length === 1 && boot.projects[0].name === '兔族少年', '默认项目「兔族少年」');
  ok(JSON.stringify(boot.categories.map((c) => c.name)) === JSON.stringify(['角色设定', '动作参考', '场景设计', '分镜图片', '视频素材', '提示词历史']), '资产分类树与默认 6 类一致');
  ok(boot.canvases.length === 1 && boot.canvases[0].name === '主画布', '默认画布「主画布」');
  const projectId = boot.projects[0].id;
  const canvasId = boot.canvases[0].id;

  section('服务商接入 + 拉取模型');
  let r = await api('POST', '/api/providers', { type: 'mock' });
  ok(r.status === 200 && r.json.provider.models.length === 3, '添加演示（mock）服务商并带 3 个模型', r.json);
  const prov = r.json.provider;
  r = await api('POST', `/api/providers/${prov.id}/pull-models`);
  ok(r.status === 200 && r.json.models.length === 3 && r.json.models[0].id === 'mock-image-pro', '拉取模型接口返回 3 个模型', r.json);
  r = await api('PUT', `/api/providers/${prov.id}`, { concurrency: 2 });
  ok(r.status === 200 && r.json.provider.concurrency === 2, '更新服务商并发上限');
  r = await api('POST', '/api/providers', { type: 'openai', name: '空地址', baseUrl: '' });
  ok(r.status === 400, 'OpenAI 服务商缺少 Base URL → 400');
  r = await api('POST', '/api/providers', { type: 'openai', name: '坏地址', baseUrl: 'ftp://x' });
  ok(r.status === 400, 'Base URL 协议非法 → 400');
  r = await api('POST', '/api/providers', { type: 'openai', name: '测试中转', baseUrl: 'https://relay.example.com/' });
  ok(r.status === 200 && r.json.provider.baseUrl === 'https://relay.example.com/v1', 'Base URL 规范化：自动补 /v1', r.json.provider && r.json.provider.baseUrl);
  const relayId = r.json.provider.id;
  r = await api('PUT', `/api/providers/${relayId}`, { models: [{ id: 'gpt-image-1', capabilities: { t2i: true, i2i: true }, sizeMode: 'openai', enabled: true }, { id: 'flux-dev', capabilities: { t2i: true, i2i: false }, sizeMode: 'flexible', enabled: false }] });
  ok(r.status === 200 && r.json.provider.models.length === 2 && r.json.provider.models[1].enabled === false, '保存多选模型与能力配置');
  r = await api('POST', `/api/providers/${relayId}/pull-models`);
  ok(r.status >= 500 && /拉取模型失败/.test(r.json.error.message || ''), '不可达服务商拉取模型 → 明确报错 (' + (r.json.error && r.json.error.message || '').slice(0, 60) + ')');
  await api('DELETE', `/api/providers/${relayId}`);

  section('参数校验');
  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'nope', prompt: 'x' }] });
  ok(r.status === 400 && /未启用|不存在/.test(r.json.error.message), '未启用模型 → 400');
  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-pro', prompt: 'x', mode: 'i2i', refs: [] }] });
  ok(r.status === 400 && /参考图/.test(r.json.error.message), '图生图缺少参考图 → 400');
  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-pro', prompt: '   ', mode: 't2i' }] });
  ok(r.status === 400 && /提示词/.test(r.json.error.message), '空提示词 → 400');

  section('文生图：多模型并排 + Base64/URL 两种返回 + 自动保存校验');
  const prompt1 = '兔族少年，月光下的草原，电影感光线';
  r = await api('POST', '/api/tasks', {
    projectId, canvasId,
    jobs: [
      { providerId: prov.id, model: 'mock-image-pro', mode: 't2i', prompt: prompt1, n: 2, ratio: '1:1', resolution: '1K', size: '1024x1024', quality: 'high', category: 'char', place: { x: 0, y: 0, cols: 2 } },
      { providerId: prov.id, model: 'mock-image-lite', mode: 't2i', prompt: prompt1, n: 2, ratio: '1:1', resolution: '1K', size: '1536x1024', quality: 'high', category: 'char', place: { x: 800, y: 0, cols: 2 } },
    ],
  });
  ok(r.status === 200 && r.json.tasks.length === 2, '一次提交 2 个模型任务');
  const [tPro, tLite] = r.json.tasks;
  const [donePro, doneLite] = await Promise.all([waitTask(tPro.id), waitTask(tLite.id)]);
  ok(donePro.status === 'succeeded' && donePro.results.length === 2, 'Pro 任务成功产出 2 张', { status: donePro.status, err: donePro.error });
  ok(donePro.cost === 0.04 && donePro.costSource === 'api', 'Pro 任务记录接口返回费用 0.04', { cost: donePro.cost, src: donePro.costSource });
  ok(donePro.durationMs > 0 && donePro.callDurationMs > 0, 'Pro 任务记录耗时 (ms)', { d: donePro.durationMs, c: donePro.callDurationMs });
  ok(donePro.attempts === 1 && donePro.results.length === 2, 'Pro 首次尝试即成功');
  ok(doneLite.status === 'succeeded' && doneLite.results.length === 2, 'Lite 任务成功产出 2 张', { status: doneLite.status, err: doneLite.error });
  ok(doneLite.cost === null && doneLite.costSource === null, 'Lite 无计费数据时 cost 为空（不编造）');

  let all = (await api('GET', '/api/bootstrap')).json;
  const assetPro = all.assets.find((a) => a.id === donePro.results[0]);
  const assetLite = all.assets.find((a) => a.id === doneLite.results[0]);
  ok(assetPro && assetPro.origin === 'base64' && assetPro.validation.format === 'png' && assetPro.validation.verified === 'full', 'Base64 返回：识别为 PNG 且结构解码校验通过', assetPro && assetPro.validation);
  ok(assetPro.width === 1024 && assetPro.height === 1024 && assetPro.bytes > 1000, 'Pro 图片尺寸 1024×1024');
  ok(assetLite && assetLite.origin === 'url' && assetLite.width === 1536 && assetLite.height === 1024, 'URL 返回：服务端下载并保存，尺寸 1536×1024', assetLite && { o: assetLite.origin, w: assetLite.width, h: assetLite.height });
  const absPro = path.join(DATA, 'files', ...assetPro.relPath.split('/'));
  ok(fs.existsSync(absPro) && sha256(fs.readFileSync(absPro)) === assetPro.sha256, '原图文件已落盘且 SHA-256 与记录一致', absPro);
  ok(inspectImage(fs.readFileSync(absPro)).ok, '落盘文件通过图片校验');
  ok(assetPro.prompt === prompt1 && assetPro.model === 'mock-image-pro' && assetPro.params.size === '1024x1024' && assetPro.params.quality === 'high' && assetPro.taskId === donePro.id, '资产关联提示词 / 模型 / 参数 / 任务');
  ok(assetPro.cost === 0.02 && assetPro.costSource === 'api', '每张资产分摊费用 0.02');
  ok(assetPro.placedCanvasId === null, '新资产未标记已上画布（供前端幂等补位）');
  const hist = (await api('GET', '/api/bootstrap')).json.promptHistory;
  ok(hist.length === 1 && hist[0].models.length === 2 && hist[0].taskIds.length === 2, '提示词历史：同提示词多模型合并为 1 条并记录两个模型', hist.length);
  const fileRes = await fetch(`${BASE}/files/${assetPro.relPath}`);
  ok(fileRes.status === 200 && fileRes.headers.get('content-type') === 'image/png', '静态文件访问 /files/... 返回 image/png');
  const rangeRes = await fetch(`${BASE}/files/${assetPro.relPath}`, { headers: { Range: 'bytes=0-99' } });
  ok(rangeRes.status === 206 && (await rangeRes.arrayBuffer()).byteLength === 100 && /bytes 0-99\//.test(rangeRes.headers.get('content-range') || ''), '媒体文件支持 Range 请求 (206)');

  section('失败重试 / 错误日志 / 手动重试 / 取消');
  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-flaky', prompt: 'flaky-自动重试', n: 1, maxRetries: 1, place: { x: 0, y: 420, cols: 1 } }] });
  let tFlaky = await waitTask(r.json.tasks[0].id);
  ok(tFlaky.status === 'succeeded' && tFlaky.attempts === 2 && tFlaky.results.length === 1, 'Flaky：首次 503 自动重试后成功（attempts=2）', { s: tFlaky.status, a: tFlaky.attempts });
  ok(tFlaky.logs.some((l) => /自动重试/.test(l.msg)) && tFlaky.logs.some((l) => /503/.test(l.msg) && l.level === 'error'), '任务日志完整记录 503 错误与重试过程');

  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-flaky', prompt: 'flaky-手动重试', n: 1, maxRetries: 0 }] });
  let tFail = await waitTask(r.json.tasks[0].id);
  ok(tFail.status === 'failed' && /503/.test(tFail.error) && tFail.attempts === 1, 'Flaky：maxRetries=0 时首次 503 直接失败', { s: tFail.status, e: tFail.error });
  r = await api('POST', `/api/tasks/${tFail.id}/retry`);
  ok(r.status === 200 && r.json.task.retriedFrom === tFail.id && r.json.task.status === 'queued', '手动重试创建新任务（retriedFrom 指向原任务）', r.json);
  const tRetry = await waitTask(r.json.task.id);
  ok(tRetry.status === 'succeeded' && tRetry.results.length === 1, '手动重试成功');
  r = await api('POST', `/api/tasks/${tRetry.id}/retry`);
  ok(r.status === 400, '已成功任务不允许重试');

  // 启用两个隐藏测试模型（损坏图片 / 坏 URL），验证失败路径后再恢复
  const baseModels = all.providers.find((p) => p.id === prov.id).models;
  r = await api('PUT', `/api/providers/${prov.id}`, { models: [...baseModels, { id: 'mock-image-broken', capabilities: {}, sizeMode: 'flexible', enabled: true }, { id: 'mock-image-badurl', capabilities: {}, sizeMode: 'flexible', enabled: true }] });
  ok(r.status === 200 && r.json.provider.models.find((m) => m.id === 'mock-image-broken').capabilities.t2i === true, '手动添加模型时缺省能力 t2i=true', r.json.provider && r.json.provider.models.slice(-1));
  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-broken', prompt: 'broken-image', n: 1 }] });
  let tBroken = await waitTask(r.json.tasks[0].id);
  ok(tBroken.status === 'failed' && /校验|CRC|截断|IEND/.test(tBroken.error) && tBroken.results.length === 0, '返回损坏图片 → 任务失败并写明校验原因', tBroken.error);
  ok(tBroken.logs.some((l) => /校验失败/.test(l.msg)), '损坏图片的错误写入任务日志');

  r = await api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-badurl', prompt: 'bad-url', n: 1 }] });
  let tBadUrl = await waitTask(r.json.tasks[0].id);
  ok(tBadUrl.status === 'failed' && /下载结果图片失败/.test(tBadUrl.error || ''), 'URL 返回但下载 404 → 任务失败', tBadUrl.error);
  await api('PUT', `/api/providers/${prov.id}`, { models: baseModels });

  // cancel (queued) — occupy the single slot with lite, then queue one and cancel it
  await api('PUT', '/api/settings', { concurrency: 1 });
  r = await api('POST', '/api/tasks', {
    projectId, canvasId,
    jobs: [
      { providerId: prov.id, model: 'mock-image-lite', prompt: 'concurrency-A', n: 1 },
      { providerId: prov.id, model: 'mock-image-lite', prompt: 'concurrency-B', n: 1 },
    ],
  });
  const [cA, cB] = r.json.tasks;
  await sleep(60);
  let rc = await api('POST', `/api/tasks/${cB.id}/cancel`);
  ok(rc.status === 200 && rc.json.task.status === 'canceled', '取消排队中的任务 → canceled', rc.json.task && rc.json.task.status);
  await waitTask(cA.id);
  rc = await api('POST', `/api/tasks/${cB.id}/cancel`);
  ok(rc.status === 400, '已结束任务不可取消');
  await api('PUT', '/api/settings', { concurrency: 2 });

  section('图生图（多张参考图 multipart）');
  const refs = [donePro.results[0], donePro.results[1], doneLite.results[0]];
  r = await api('POST', '/api/tasks', {
    projectId, canvasId,
    jobs: [{ providerId: prov.id, model: 'mock-image-pro', mode: 'i2i', prompt: '保持角色一致的三视图', n: 2, refs, ratio: '3:2', resolution: '1K', size: '1024x768', category: 'char', place: { x: 0, y: 900, cols: 2 } }],
  });
  const tI2i = await waitTask(r.json.tasks[0].id);
  ok(tI2i.status === 'succeeded' && tI2i.mode === 'i2i' && tI2i.references.length === 3 && tI2i.results.length === 2, '图生图：3 张参考图 + 2 张结果成功', { s: tI2i.status, e: tI2i.error });
  all = (await api('GET', '/api/bootstrap')).json;
  const aI2i = all.assets.find((a) => a.id === tI2i.results[0]);
  ok(aI2i && aI2i.width === 1024 && aI2i.height === 768 && aI2i.category === 'char' && aI2i.mode === 'i2i' && aI2i.cost === 0.025, '图生图资产记录尺寸/归档分类/模式/单张费用', aI2i && { w: aI2i.width, h: aI2i.height, c: aI2i.category, cost: aI2i.cost });
  const h2 = all.promptHistory.find((h) => h.mode === 'i2i');
  ok(h2 && h2.references.length === 3 && h2.mode === 'i2i', '提示词历史保存参考图与模式，可一键复用');

  section('并发上限');
  await api('PUT', '/api/settings', { concurrency: 1 });
  const t0 = Date.now();
  r = await api('POST', '/api/tasks', {
    projectId, canvasId,
    jobs: [1, 2, 3].map((i) => ({ providerId: prov.id, model: 'mock-image-lite', prompt: '并发测试-' + i, n: 1 })),
  });
  const ids = r.json.tasks.map((t) => t.id);
  let maxRunning = 0;
  let done = 0;
  while (done < ids.length && Date.now() - t0 < 20000) {
    const tasks = (await api('GET', '/api/tasks?limit=20')).json.tasks.filter((t) => ids.includes(t.id));
    const run = tasks.filter((t) => t.status === 'running').length;
    maxRunning = Math.max(maxRunning, run);
    done = tasks.filter((t) => t.status === 'succeeded').length;
    if (done < ids.length) await sleep(30);
  }
  const elapsed = Date.now() - t0;
  ok(done === 3, '3 个任务全部完成');
  ok(maxRunning === 1, '并发=1 时任意时刻最多 1 个 running（实测 ' + maxRunning + '）');
  ok(elapsed >= 900, '队列串行执行耗时 ≥ 3×单任务延时（实测 ' + elapsed + 'ms）');
  await api('PUT', '/api/settings', { concurrency: 2 });

  section('导入 / 归档 / 删除 / 画布');
  const impPng = renderMockImage({ width: 320, height: 240, prompt: 'import', seed: 'im' });
  r = await api('POST', '/api/assets/import', { projectId, filename: '参考图.png', dataUrl: 'data:image/png;base64,' + impPng.toString('base64'), category: 'char' });
  ok(r.status === 200 && r.json.asset.kind === 'image' && r.json.asset.category === 'char' && r.json.asset.source === 'upload' && r.json.asset.width === 320, '导入 Base64 图片 → 校验后保存并归类「角色设定」', r.json.asset && r.json.asset.category);
  const impId = r.json.asset.id;
  r = await api('POST', '/api/assets/import', { projectId, filename: 'fake.png', dataUrl: 'data:image/png;base64,' + Buffer.from('not really a png').toString('base64') });
  ok(r.status === 400 && /校验失败/.test(r.json.error.message), '导入伪造图片 → 400 校验失败');
  const mp4 = Buffer.alloc(64);
  mp4.writeUInt32BE(24, 0); mp4.write('ftypisom', 4, 'latin1');
  r = await api('POST', '/api/assets/import', { projectId, filename: '镜头01.mp4', dataUrl: 'data:video/mp4;base64,' + mp4.toString('base64') });
  ok(r.status === 200 && r.json.asset.kind === 'video' && r.json.asset.category === 'video', '导入视频 → 校验文件头并归入「视频素材」', r.json.asset && r.json.asset.kind);
  const vidId = r.json.asset.id;
  r = await api('PATCH', `/api/assets/${impId}`, { category: 'action', title: '新标题' });
  ok(r.status === 200 && r.json.asset.category === 'action' && r.json.asset.title === '新标题', '资产移动分类 / 重命名');
  r = await api('DELETE', `/api/assets/${impId}`);
  ok(r.status === 200, '删除资产');
  all = (await api('GET', '/api/bootstrap')).json;
  ok(!all.assets.some((a) => a.id === impId), '删除后资产列表不再包含');
  ok(fs.existsSync(path.join(DATA, 'trash')) && fs.readdirSync(path.join(DATA, 'trash')).some((f) => f.startsWith(impId)), '被删文件移入 data/trash（可恢复）');

  r = await api('POST', '/api/assets/import', { projectId, filename: 'bad.exe', dataUrl: 'data:application/octet-stream;base64,' + Buffer.from('MZ\x90\x00 definitely not media').toString('base64') });
  ok(r.status === 400, '非媒体文件导入 → 400');

  section('3D 预演（CozyClay 外挂桥接）');
  r = await api('GET', `/api/cozyclay/status?projectId=${projectId}`);
  ok(r.status === 200 && r.json.enabled === true && r.json.running === false && r.json.sceneDir.includes('cozyclay') && r.json.sceneDir.includes(projectId), '3D 预演默认开启、未启动且按项目分目录');
  r = await api('GET', '/api/cozyclay/status?projectId=missing-project');
  ok(r.status === 404, '3D 预演状态查询不存在的项目 → 404');
  r = await api('POST', '/api/cozyclay/import-export', { projectId });
  ok(r.status === 404 && /还没有找到 3D 预演导出/.test(r.json.error.message), '没有导出时导入 → 404 提示');
  r = await api('POST', '/api/cozyclay/capture', { projectId });
  ok(r.status === 409 && /请先点击「3D 预演」/.test(r.json.error.message), '未启动编辑器时截帧 → 409 提示');
  await api('PUT', '/api/settings', { cozyclay: { enabled: false } });
  r = await api('POST', '/api/cozyclay/open', { projectId });
  ok(r.status === 400 && /已.*关闭/.test(r.json.error.message), '关闭 3D 预演开关后禁止启动');
  r = await api('GET', `/api/cozyclay/status?projectId=${projectId}`);
  ok(r.json.enabled === false, '状态接口反映 3D 预演开关为关闭');
  await api('PUT', '/api/settings', { cozyclay: { enabled: true } });

  const cozyExports = path.join(DATA, 'cozyclay', projectId, 'scene', 'exports');
  fs.mkdirSync(cozyExports, { recursive: true });
  const cozyMp4 = Buffer.alloc(64);
  cozyMp4.writeUInt32BE(24, 0); cozyMp4.write('ftypisom', 4, 'latin1');
  fs.writeFileSync(path.join(cozyExports, 'export-test-0001.mp4'), cozyMp4);
  r = await api('POST', '/api/cozyclay/import-export', { projectId });
  ok(r.status === 200 && r.json.existed === false && r.json.asset.kind === 'video' && r.json.asset.category === 'video' && r.json.asset.origin === 'cozyclay' && r.json.asset.cozyclay && r.json.asset.cozyclay.file === 'export-test-0001.mp4', '导入 CozyClay 导出 MP4 → 视频素材', r.json.error && r.json.error.message);
  const cozyAssetId = r.json.asset && r.json.asset.id;
  r = await api('POST', '/api/cozyclay/import-export', { projectId });
  ok(r.status === 200 && r.json.existed === true && r.json.asset.id === cozyAssetId, '同一导出重复导入 → 去重返回已有资产');
  const cozyCount = (await api('GET', '/api/bootstrap')).json.assets.filter((a) => a.origin === 'cozyclay').length;
  ok(cozyCount === 1, '去重后只新增 1 个 3D 预演资产', cozyCount);
  r = await api('POST', '/api/cozyclay/import-export', { projectId, category: 'char' });
  ok(r.status === 400 && /不匹配/.test(r.json.error.message), '3D 预演导出视频不能导入图片目录');

  // canvas save/load
  const nodes = [{ id: 'n_text1', type: 'text', x: 10, y: 20, w: 320, h: 180, text: '月光下的兔族少年' }, { id: 'n_' + donePro.results[0], type: 'image', assetId: donePro.results[0], x: 380, y: 20, w: 340, h: 340 }];
  const edges = [{ id: 'e_1', from: 'n_text1', to: 'n_' + donePro.results[0] }];
  r = await api('PUT', `/api/canvases/${canvasId}`, { nodes, edges, viewport: { x: 120, y: 80, k: 0.8 } });
  ok(r.status === 200, '保存画布节点 / 连线 / 视口');
  r = await api('GET', `/api/canvases/${canvasId}`);
  ok(r.json.canvas.nodes.length === 2 && r.json.canvas.edges.length === 1 && r.json.canvas.viewport.k === 0.8, '读取画布内容一致');
  r = await api('POST', `/api/assets/${donePro.results[0]}/placed`, { canvasId });
  ok(r.status === 200, '标记资产已放入画布（幂等补位）');

  section('SSE 事件');
  const sseTaskPromise = {};
  const sse = await new Promise((resolve) => {
    const req = http.get(`${BASE}/api/events`, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; if (buf.includes('event: task') && buf.includes('event: log')) { resolve({ ok: true, sample: buf.slice(0, 160) }); req.destroy(); } });
      setTimeout(() => { resolve({ ok: false, buf }); req.destroy(); }, 3000);
    });
    req.on('error', () => resolve({ ok: false, buf: 'error' }));
    setTimeout(() => {
      api('POST', '/api/tasks', { projectId, canvasId, jobs: [{ providerId: prov.id, model: 'mock-image-lite', prompt: 'sse-test', n: 1, place: { x: 1500, y: 0, cols: 1 } }] })
        .then((x) => waitTask(x.json.tasks[0].id))
        .then((t) => { sseTaskPromise.result = t; })
        .catch((e) => { sseTaskPromise.result = { error: String(e) }; });
    }, 300);
  });
  ok(sse.ok, 'SSE 流推送 task / log 事件', sse.sample || sse.buf);
  await sleep(1200);

  section('持久化：重启服务后数据仍在');
  const before = (await api('GET', '/api/bootstrap')).json;
  const assetCountBefore = before.assets.length;
  const taskCountBefore = before.tasks.length;
  await stopServer('SIGKILL');
  await sleep(300);
  await startServer();
  const after = (await api('GET', '/api/bootstrap')).json;
  ok(after.assets.length === assetCountBefore && after.tasks.length === taskCountBefore, `重启后资产(${after.assets.length})与任务(${after.tasks.length})数量不变`, { a: after.assets.length, b: assetCountBefore });
  const stillThere = await fetch(`${BASE}/files/${assetPro.relPath}`);
  const bytes = Buffer.from(await stillThere.arrayBuffer());
  ok(stillThere.status === 200 && bytes.equals(fs.readFileSync(absPro)), '重启后原图仍可通过 /files 访问且字节一致');
  const cv = (await api('GET', `/api/canvases/${canvasId}`)).json.canvas;
  ok(cv.nodes.length === 2 && cv.edges.length === 1, '重启后画布节点与连线仍在');
  ok(after.providers.some((p) => p.id === prov.id && p.models.length === 3), '重启后服务商与模型配置仍在');
  ok(after.promptHistory.length === before.promptHistory.length && after.promptHistory.length >= 4, '重启后提示词历史仍在 (' + after.promptHistory.length + ')');
  ok(fs.existsSync(path.join(DATA, 'db.json')), 'data/db.json 存在');

  section('项目与画布管理');
  r = await api('POST', '/api/projects', { name: '新项目 · 测试' });
  ok(r.status === 200 && r.json.project.name === '新项目 · 测试' && r.json.canvas.name === '主画布', '新建项目自动带默认画布');
  const pid2 = r.json.project.id;
  r = await api('PUT', `/api/projects/${pid2}`, { name: '改名项目' });
  ok(r.status === 200 && r.json.project.name === '改名项目', '项目重命名');
  r = await api('DELETE', `/api/projects/${pid2}`);
  ok(r.status === 200, '删除项目');
  r = await api('DELETE', `/api/projects/${projectId}`);
  ok(r.status === 400, '最后一个项目不可删除');

  fs.rmSync(DATA, { recursive: true, force: true });
}

main()
  .catch((e) => { console.error('\n[测试异常]', e); failures.push('exception: ' + e.message); })
  .finally(async () => {
    await stopServer('SIGTERM');
    console.log(`\n=== 结果: ${passed} 通过, ${failures.length} 失败 ===`);
    if (failures.length) { console.log('失败项:\n - ' + failures.join('\n - ')); process.exit(1); }
    process.exit(0);
  });
