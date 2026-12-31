'use strict';
/**
 * Built-in demo provider ("mock"): speaks the same OpenAI-compatible Images API shape
 * (GET /models, POST /images/generations, POST /images/edits) but renders deterministic
 * local PNG posters, so the whole workbench can be exercised without a real API key.
 * - mock-image-pro    → b64_json response, includes usage.cost
 * - mock-image-lite   → url response (file must be downloaded by the server), no cost field
 * - mock-image-flaky  → first call per prompt returns HTTP 503 (exercises auto-retry)
 * - mock-image-broken → returns a truncated PNG (hidden; exercises validation failure path)
 */
const { renderMockImage } = require('./png');
const { sleepAbortable } = require('./providers');

const MODELS = [
  { id: 'mock-image-pro', label: '演示 Pro · Base64 返回 · 含费用', capabilities: { t2i: true, i2i: true }, sizeMode: 'flexible', enabled: true },
  { id: 'mock-image-lite', label: '演示 Lite · URL 返回 · 无费用字段', capabilities: { t2i: true, i2i: true }, sizeMode: 'openai', enabled: true },
  { id: 'mock-image-flaky', label: '演示 Flaky · 首次 503 用于验证自动重试', capabilities: { t2i: true, i2i: true }, sizeMode: 'flexible', enabled: true },
];
const LISTED_IDS = MODELS.map((m) => m.id);

const mockFiles = new Map();
const flakySeen = new Set();

function parseSize(size) {
  const m = /^(\d{2,5})\s*[x×*]\s*(\d{2,5})$/i.exec(String(size || ''));
  if (!m) return { width: 1024, height: 1024 };
  const clamp = (v) => Math.max(256, Math.min(2048, Math.round(v / 8) * 8));
  return { width: clamp(Number(m[1])), height: clamp(Number(m[2])) };
}

function err(res, status, message, type = 'invalid_request_error') {
  json(res, status, { error: { message, type } });
}
function json(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'x-mock-provider': '1', ...(extraHeaders || {}) });
  res.end(body);
}

function generate({ model, prompt, n, size, refCount, variant }) {
  const count = Math.max(1, Math.min(8, Number(n) || 1));
  const { width, height } = parseSize(size);
  const items = [];
  for (let i = 0; i < count; i++) {
    const png = renderMockImage({ width, height, prompt, seed: `${model}|${variant}|${Date.now()}_${i}`, index: i, refCount });
    if (model === 'mock-image-lite') {
      const id = `mk_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${i}`;
      mockFiles.set(id, png);
      if (mockFiles.size > 300) { const first = mockFiles.keys().next().value; mockFiles.delete(first); }
      items.push({ url: `/mock/files/${id}.png` });
    } else if (model === 'mock-image-badurl') {
      items.push({ url: `/mock/files/missing-${i}.png` });
    } else if (model === 'mock-image-broken') {
      items.push({ b64_json: png.subarray(0, Math.floor(png.length * 0.6)).toString('base64') });
    } else {
      items.push({ b64_json: png.toString('base64') });
    }
  }
  return { items, count };
}

/** POST /mock/v1/images/generations  (JSON body already parsed) */
async function handleGenerations(body, res) {
  const model = String(body.model || 'mock-image-pro');
  const prompt = String(body.prompt == null ? '' : body.prompt);
  const known = LISTED_IDS.includes(model) || model === 'mock-image-broken' || model === 'mock-image-badurl';
  if (!known) return err(res, 404, `模型不存在: ${model}`);
  if (!prompt.trim()) return err(res, 400, 'prompt 不能为空');
  if (model === 'mock-image-flaky') {
    const key = prompt + '|' + (body.n || 1);
    if (!flakySeen.has(key)) {
      flakySeen.add(key);
      return err(res, 503, 'mock 上游繁忙（Flaky 模型首次调用故意失败，用于验证自动重试）', 'server_error');
    }
  }
  await sleepAbortable(model === 'mock-image-lite' ? 350 : 600, undefined);
  const { items, count } = generate({ model, prompt, n: body.n, size: body.size, refCount: 0, variant: 't2i' });
  const payload = { created: Math.floor(Date.now() / 1000), data: items };
  if (model === 'mock-image-pro') payload.usage = { cost: Math.round(0.02 * count * 1e4) / 1e4, currency: 'USD' };
  return json(res, 200, payload);
}

/** POST /mock/v1/images/edits  (multipart parsed by caller) */
async function handleEdits(fields, files, res) {
  const model = String(fields.model || 'mock-image-pro');
  const prompt = String(fields.prompt == null ? '' : fields.prompt);
  const known = LISTED_IDS.includes(model) || model === 'mock-image-broken' || model === 'mock-image-badurl';
  if (!known) return err(res, 404, `模型不存在: ${model}`);
  if (!files.length) return err(res, 400, '图生图需要至少 1 张参考图（字段 image / image[]）');
  if (model === 'mock-image-flaky') {
    const key = 'i2i|' + prompt + '|' + files.length;
    if (!flakySeen.has(key)) { flakySeen.add(key); return err(res, 503, 'mock 上游繁忙（Flaky 模型首次调用故意失败）', 'server_error'); }
  }
  await sleepAbortable(500 + files.length * 120, undefined);
  const { items, count } = generate({ model, prompt, n: fields.n, size: fields.size, refCount: files.length, variant: 'i2i' });
  const payload = { created: Math.floor(Date.now() / 1000), data: items };
  if (model === 'mock-image-pro') payload.usage = { cost: Math.round(0.025 * count * 1e4) / 1e4, currency: 'USD' };
  return json(res, 200, payload);
}

function serveMockFile(id, res) {
  const png = mockFiles.get(id);
  if (!png) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('mock file expired'); }
  res.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length, 'Cache-Control': 'public, max-age=3600' });
  res.end(png);
}

module.exports = { MODELS, LISTED_IDS, handleGenerations, handleEdits, serveMockFile };
