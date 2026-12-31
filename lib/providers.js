'use strict';
const { normalizeBaseUrl, originOf, authHeaders, snippet } = require('./util');

class ProviderError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = opts.status || null;
    this.retryable = !!opts.retryable;
    this.retryAfterMs = opts.retryAfterMs || null;
    this.canceled = !!opts.canceled;
    this.bodySnippet = opts.bodySnippet || '';
  }
}

const GEN_TIMEOUT_MS = 300000;
const DOWNLOAD_TIMEOUT_MS = 150000;
const MAX_DOWNLOAD_BYTES = 96 * 1024 * 1024;

function isRetryableStatus(status) {
  return status === 408 || status === 409 || status === 425 || status === 429 || status >= 500;
}

function sleepAbortable(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) return reject(new ProviderError('任务已取消', { canceled: true }));
    const t = setTimeout(() => { if (signal) signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new ProviderError('任务已取消', { canceled: true })); };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function doFetch(url, options, timeoutMs, externalSignal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  const onAbort = () => ctrl.abort();
  if (externalSignal) {
    if (externalSignal.aborted) ctrl.abort();
    else externalSignal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await fetch(url, { ...options, signal: ctrl.signal });
  } catch (e) {
    if (externalSignal && externalSignal.aborted) throw new ProviderError('任务已取消', { canceled: true });
    if (timedOut) throw new ProviderError(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`, { retryable: true });
    const cause = (e.cause && (e.cause.code || e.cause.message)) || e.code || '';
    throw new ProviderError(`网络错误: ${e.message}${cause ? ' · ' + cause : ''}`, { retryable: true });
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort);
  }
}

async function parseErrorResponse(res, prefix = '接口错误') {
  let text = '';
  try { text = await res.text(); } catch (e) { /* ignore */ }
  let message = '';
  try {
    const j = JSON.parse(text);
    const e = j.error;
    if (e) message = typeof e === 'string' ? e : (e.message || JSON.stringify(e));
    else if (j.message) message = typeof j.message === 'string' ? j.message : JSON.stringify(j.message);
    else if (j.msg) message = String(j.msg);
    else if (j.detail) message = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail);
  } catch (e) { /* not json */ }
  if (!message) message = snippet(text, 240) || '（无响应内容）';
  const retryAfter = res.headers.get('retry-after');
  let retryAfterMs = null;
  if (retryAfter) {
    const s = Number(retryAfter);
    if (Number.isFinite(s)) retryAfterMs = Math.min(60000, Math.max(0, s * 1000));
    else { const d = Date.parse(retryAfter); if (Number.isFinite(d)) retryAfterMs = Math.min(60000, Math.max(0, d - Date.now())); }
  }
  return new ProviderError(`${prefix} HTTP ${res.status}: ${message}`, {
    status: res.status,
    retryable: isRetryableStatus(res.status),
    retryAfterMs,
    bodySnippet: snippet(text, 600),
  });
}

/* ------------------------------ model pull ------------------------------ */
function extractModelIds(json) {
  let arr = null;
  if (Array.isArray(json)) arr = json;
  else if (json && Array.isArray(json.data)) arr = json.data;
  else if (json && Array.isArray(json.models)) arr = json.models;
  else if (json && Array.isArray(json.result)) arr = json.result;
  else if (json && Array.isArray(json.list)) arr = json.list;
  else if (json && json.data && Array.isArray(json.data.models)) arr = json.data.models;
  if (!arr) return [];
  const ids = [];
  for (const it of arr) {
    let id = null;
    if (typeof it === 'string') id = it;
    else if (it && typeof it === 'object') id = it.id || it.model || it.name || it.model_name || null;
    if (id) ids.push(String(id));
  }
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

async function pullModels(provider) {
  const base = normalizeBaseUrl(provider.baseUrl);
  const t0 = Date.now();
  const res = await doFetch(`${base}/models`, {
    method: 'GET',
    headers: { Accept: 'application/json', ...authHeaders(provider.apiKey) },
  }, 25000, null);
  if (!res.ok) throw await parseErrorResponse(res, '拉取模型失败');
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {
    throw new ProviderError('模型列表返回的不是 JSON: ' + snippet(text, 160), { retryable: false, bodySnippet: snippet(text, 400) });
  }
  const ids = extractModelIds(json);
  if (!ids.length) {
    throw new ProviderError('接口未返回任何模型（已识别响应结构，但列表为空）', { retryable: false, bodySnippet: snippet(text, 400) });
  }
  return { ids, latencyMs: Date.now() - t0 };
}

const RE_IMAGE = /(gpt-image|dall-?e|imagen|flux|stable-?diffusion|sdxl|sd-?xl|\bsd3|sd-?3\.5|seedream|kolors|qwen-?image|nano-?banana|ideogram|recraft|midjourney|kandinsky|hunyuan-?image|grok[^/]*image|gemini[^/]*image|image[-_ ]?(gen|generation|preview|\d)|(^|[^a-z])image([^a-z]|$))/i;
const RE_NON_IMAGE = /(video|sora|veo\b|kling|seedance|wan2|whisper|tts\b|audio|speech|embed|moderation|rerank|transcrib|realtime|tts-|asr|music|voice)/i;

/** Heuristic model classifier used to pre-check likely image models after a pull. */
function guessModel(id) {
  const s = String(id);
  const neg = RE_NON_IMAGE.test(s);
  const pos = RE_IMAGE.test(s) && !neg;
  const isOpenAI = /(gpt-image|dall-?e)/i.test(s);
  const noEdit = /(dall-?e-?3|dalle3)/i.test(s);
  return {
    imageLikely: pos,
    capabilities: { t2i: pos, i2i: pos && !noEdit },
    sizeMode: isOpenAI ? 'openai' : 'flexible',
  };
}

/* --------------------------- response parsing --------------------------- */
function stripDataUrl(s) {
  return String(s).replace(/^data:[^;,]+;base64,/i, '');
}

function decodeBase64Image(str) {
  let s = stripDataUrl(String(str || '')).trim();
  if (!s) throw new ProviderError('接口返回了空的 base64 图片数据');
  s = s.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(s)) throw new ProviderError('接口返回的 base64 图片数据包含非法字符');
  const buf = Buffer.from(s, 'base64');
  if (!buf.length) throw new ProviderError('接口返回的 base64 图片数据解码后为空');
  return buf;
}

function normalizeItem(obj) {
  if (obj == null) return null;
  if (typeof obj === 'string') {
    const s = obj.trim();
    if (/^https?:\/\//i.test(s)) return { url: s };
    if (s.length > 64) return { b64_json: stripDataUrl(s) };
    return null;
  }
  if (typeof obj !== 'object') return null;
  const b64 = obj.b64_json || obj.b64 || obj.base64 || obj.image_base64 || obj.imageBase64 || null;
  let url = obj.url || null;
  if (!url && typeof obj.image_url === 'string') url = obj.image_url;
  if (!url && obj.image_url && typeof obj.image_url.url === 'string') url = obj.image_url.url;
  const out = {};
  if (b64) out.b64_json = stripDataUrl(b64);
  if (!out.b64_json && url) out.url = url;
  if (!out.b64_json && !out.url) {
    const img = obj.image;
    if (typeof img === 'string') {
      if (/^https?:\/\//i.test(img)) out.url = img;
      else if (/^data:image\//i.test(img) || img.length > 64) out.b64_json = stripDataUrl(img);
    }
  }
  const rp = obj.revised_prompt || obj.revisedPrompt || null;
  if (rp) out.revised_prompt = rp;
  return (out.b64_json || out.url) ? out : null;
}

function extractItems(json) {
  if (!json || typeof json !== 'object') return [];
  let list = null;
  if (Array.isArray(json.data)) list = json.data;
  else if (Array.isArray(json.images)) list = json.images;
  else if (Array.isArray(json.output)) list = json.output;
  else if (Array.isArray(json.result)) list = json.result;
  else if (json.data && Array.isArray(json.data.images)) list = json.data.images;
  if (!list) return [];
  const items = [];
  for (const el of list) {
    const it = normalizeItem(el);
    if (it) items.push(it);
  }
  return items;
}

function extractCost(json, pricePerImage, count) {
  if (!json || typeof json !== 'object') return { cost: null, costSource: null };
  const cands = [
    json.cost, json.total_cost, json.totalCost,
    json.usage && json.usage.cost, json.usage && json.usage.total_cost, json.usage && json.usage.totalCost,
    json.billing && json.billing.cost,
  ];
  for (const c of cands) {
    const n = typeof c === 'string' ? Number(c) : c;
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) return { cost: n, costSource: 'api' };
  }
  if (Array.isArray(json.data)) {
    let sum = 0; let found = false;
    for (const it of json.data) {
      const c = it && (it.cost != null ? it.cost : it.price);
      const n = typeof c === 'string' ? Number(c) : c;
      if (typeof n === 'number' && Number.isFinite(n)) { sum += n; found = true; }
    }
    if (found) return { cost: Math.round(sum * 1e6) / 1e6, costSource: 'api' };
  }
  const price = Number(pricePerImage);
  if (Number.isFinite(price) && price > 0 && count > 0) {
    return { cost: Math.round(price * count * 1e6) / 1e6, costSource: 'estimate' };
  }
  return { cost: null, costSource: null };
}

/* ------------------------------ generation ------------------------------ */
/**
 * One API call. Either text-to-image (`/images/generations`) or image-to-image (`/images/edits`, multipart).
 * @returns {Promise<{items:Array, cost:number|null, costSource:string|null, httpStatus:number}>}
 */
async function generateOnce({ provider, model, mode, prompt, negativePrompt, size, quality, n, refs, extra, signal }) {
  const base = normalizeBaseUrl(provider.baseUrl);
  const headers = { Accept: 'application/json', ...authHeaders(provider.apiKey) };
  const extraObj = extra && typeof extra === 'object' ? extra : {};
  let url;
  let init;

  const commonFields = {};
  commonFields.model = model;
  commonFields.prompt = prompt || '';
  if (size) commonFields.size = size;
  if (quality) commonFields.quality = quality;
  if (n) commonFields.n = n;
  if (mode === 'i2i' && negativePrompt) commonFields.negative_prompt = negativePrompt;

  if (mode === 'i2i') {
    if (!refs || !refs.length) throw new ProviderError('图生图缺少参考图');
    url = `${base}/images/edits`;
    const fd = new FormData();
    for (const [k, v] of Object.entries(commonFields)) {
      if (v !== undefined && v !== null && v !== '') fd.append(k, String(v));
    }
    for (const [k, v] of Object.entries(extraObj)) {
      if (v === undefined || v === null) continue;
      fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    }
    refs.forEach((ref, i) => {
      const field = refs.length === 1 ? 'image' : 'image[]';
      const blob = new Blob([ref.buf], { type: ref.mime || 'image/png' });
      fd.append(field, blob, ref.filename || `ref_${i + 1}.png`);
    });
    init = { method: 'POST', headers, body: fd };
  } else {
    url = `${base}/images/generations`;
    const body = { ...extraObj, ...commonFields };
    if (negativePrompt) body.negative_prompt = negativePrompt;
    init = { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
  }

  const res = await doFetch(url, { ...init, redirect: 'error' }, GEN_TIMEOUT_MS, signal);
  if (!res.ok) throw await parseErrorResponse(res, '生成接口返回错误');
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) {
    throw new ProviderError('生成接口返回的不是 JSON: ' + snippet(text, 200), { retryable: true, bodySnippet: snippet(text, 600) });
  }
  if (json && json.error) {
    const e = json.error;
    const msg = typeof e === 'string' ? e : (e.message || JSON.stringify(e));
    throw new ProviderError('生成接口返回错误: ' + msg, { retryable: false, bodySnippet: snippet(text, 600) });
  }
  const items = extractItems(json);
  if (!items.length) {
    throw new ProviderError('生成接口未返回图片数据（响应中没有 data[].b64_json 或 data[].url）', { retryable: false, bodySnippet: snippet(text, 600) });
  }
  const { cost, costSource } = extractCost(json, provider.pricePerImage, items.length || n || 1);
  return { items, cost, costSource, requestId: (res.headers.get('x-request-id') || '').slice(0,128), httpStatus: res.status };
}

/* ------------------------------- download ------------------------------- */
async function downloadBuffer(rawUrl, { provider, signal, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const base = normalizeBaseUrl(provider.baseUrl);
  let abs;
  try {
    abs = new URL(rawUrl, base + '/').toString();
  } catch (e) {
    throw new ProviderError('结果图片 URL 非法: ' + snippet(rawUrl, 120), { retryable: false });
  }
  const headers = {};
  // Only send the API key back when the file lives on the same origin as the API endpoint.
  if (originOf(abs) === originOf(base)) Object.assign(headers, authHeaders(provider.apiKey));
  const res = await doFetch(abs, { method: 'GET', headers, redirect: 'follow' }, timeoutMs, signal);
  if (!res.ok) {
    throw new ProviderError(`下载结果图片失败 HTTP ${res.status}`, { status: res.status, retryable: isRetryableStatus(res.status) });
  }
  const lenHeader = Number(res.headers.get('content-length') || 0);
  if (lenHeader && lenHeader > MAX_DOWNLOAD_BYTES) {
    throw new ProviderError(`结果图片过大（${Math.round(lenHeader / 1048576)}MB）`, { retryable: false });
  }
  let ab;
  try { ab = await res.arrayBuffer(); } catch (e) {
    if (signal && signal.aborted) throw new ProviderError('任务已取消', { canceled: true });
    throw new ProviderError('下载结果图片时连接中断: ' + e.message, { retryable: true });
  }
  const buf = Buffer.from(ab);
  if (!buf.length) throw new ProviderError('下载的结果图片为空', { retryable: true });
  if (buf.length > MAX_DOWNLOAD_BYTES) throw new ProviderError('结果图片超过大小限制', { retryable: false });
  return { buf, url: abs };
}

module.exports = {
  ProviderError, pullModels, guessModel, generateOnce, downloadBuffer,
  decodeBase64Image, extractItems, extractCost, normalizeItem, sleepAbortable, doFetch,
  isRetryableStatus, GEN_TIMEOUT_MS, DOWNLOAD_TIMEOUT_MS,
};
