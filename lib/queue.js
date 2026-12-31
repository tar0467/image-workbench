'use strict';
const fs = require('fs');
const store = require('./store');
const events = require('./events');
const providers = require('./providers');
const { inspectImage } = require('./imagecheck');
const { HttpError, uid, sha256, round, IMAGE_EXT } = require('./util');

const ALLOWED_QUALITY = new Set(['auto', 'low', 'medium', 'high', 'standard', 'hd']);
const CELL = 360;
const running = new Map(); // taskId -> { abort, providerId }

function db() { return store.getDb(); }
function logEntry(level, msg) { return { t: Date.now(), level, msg: String(msg) }; }

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (!Number.isFinite(n)) return dflt;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function emitTask(task) { events.emit('task', task); }

function pushLog(task, level, msg) {
  task.logs.push(logEntry(level, msg));
  if (task.logs.length > 80) task.logs.splice(0, task.logs.length - 80);
}

/* ------------------------------ validation ------------------------------ */
function normalizeJob(raw, ctx) {
  if (!raw || typeof raw !== 'object') throw new HttpError(400, '任务参数非法');
  const d = db();
  const provider = d.providers.find((p) => p.id === raw.providerId);
  if (!provider) throw new HttpError(400, `服务商不存在: ${raw.providerId || '(空)'}`);
  const model = String(raw.model || '');
  if (!model) throw new HttpError(400, '缺少模型');
  const mcfg = (provider.models || []).find((m) => m.id === model);
  if (!mcfg || mcfg.enabled === false) throw new HttpError(400, `模型未启用或不存在: ${model}`);
  const caps = mcfg.capabilities || { t2i: true, i2i: true };
  const mode = raw.mode === 'i2i' ? 'i2i' : 't2i';
  if (mode === 'i2i' && !caps.i2i) throw new HttpError(400, `模型 ${model} 不支持图生图`);
  if (mode === 't2i' && !caps.t2i) throw new HttpError(400, `模型 ${model} 不支持文生图`);

  const prompt = String(raw.prompt == null ? '' : raw.prompt).trim();
  if (prompt.length > 20000) throw new HttpError(400, '提示词过长（上限 20000 字符）');
  const negativePrompt = String(raw.negativePrompt == null ? '' : raw.negativePrompt).trim();

  let refs = [];
  if (mode === 'i2i') {
    refs = [...new Set((Array.isArray(raw.refs) ? raw.refs : []).map(String))];
    if (!refs.length) throw new HttpError(400, '图生图至少需要 1 张参考图');
    if (refs.length > 8) throw new HttpError(400, '参考图最多 8 张');
    for (const id of refs) {
      const a = d.assets.find((x) => x.id === id && x.kind === 'image');
      if (!a) throw new HttpError(400, `参考图不存在或已删除: ${id}`);
      if (!fs.existsSync(store.assetAbsPath(a))) throw new HttpError(400, `参考图文件丢失: ${id}`);
    }
  } else {
    refs = [];
  }
  if (!prompt && mode === 't2i') throw new HttpError(400, '提示词不能为空');
  if (!prompt && !refs.length) throw new HttpError(400, '提示词不能为空');

  const n = clampInt(raw.n, 1, 8, 1);
  const size = typeof raw.size === 'string' && /^\d{2,5}x\d{2,5}$/.test(raw.size) ? raw.size : undefined;
  let quality;
  if (typeof raw.quality === 'string' && ALLOWED_QUALITY.has(raw.quality)) quality = raw.quality;
  const extra = raw.extra && typeof raw.extra === 'object' && !Array.isArray(raw.extra) ? raw.extra : null;
  if (extra && JSON.stringify(extra).length > 4096) throw new HttpError(400, '附加参数过大（上限 4KB）');
  const folder = store.getCategory(ctx.projectId, raw.category);
  const category = folder && !folder.special && (!folder.media || folder.media === 'image') ? folder.id : 'char';
  let place = null;
  if (raw.place && typeof raw.place === 'object') {
    const x = Number(raw.place.x), y = Number(raw.place.y);
    if (Number.isFinite(x) && Number.isFinite(y)) place = { x: Math.round(x), y: Math.round(y), cols: clampInt(raw.place.cols, 1, 8, 1), anchorNodeId: raw.place.anchorNodeId ? String(raw.place.anchorNodeId).slice(0, 80) : null };
  }
  return {
    batchId: ctx.batchId,
    projectId: ctx.projectId,
    canvasId: ctx.canvasId || null,
    category,
    providerId: provider.id,
    providerName: provider.name,
    model,
    mode,
    prompt,
    negativePrompt,
    ratio: raw.ratio ? String(raw.ratio).slice(0, 16) : '1:1',
    resolution: raw.resolution ? String(raw.resolution).slice(0, 16) : '1K',
    size: size || null,
    quality: quality || null,
    n,
    extra,
    maxRetries: clampInt(raw.maxRetries, 0, 10, clampInt(d.settings.maxRetries, 0, 10, 1)),
    references: refs,
    refRoles: refs.map((_,i) => String(raw.refRoles?.[i] || '').trim().slice(0,60)),
    place,
  };
}

/**
 * Create one or more queued tasks. Returns { batchId, tasks, historyEntry }.
 * payload: { projectId?, canvasId?, jobs: [...] }
 */
function guardCharge(jobs, d, requestId) {
  const now = Date.now();
  const recent = (d.chargeGuard || []).filter(x => now - x.time < 86400000);
  const pending = [];
  for (const j of jobs) {
    if (d.providers.find(p => p.id === j.providerId)?.type === 'mock') continue;
    if (j.resolution === '4K' || (j.size && Math.max(...j.size.split('x').map(Number)) > 2048)) throw new HttpError(400, '中转最大支持 2K（长边 2048）');
    if (Object.keys(j.extra || {}).some(k => /^(size|resolution|width|height|n|model|image(\[\])?|quality|prompt|negative_prompt|aspect_ratio|image_size|num_images|batch_size)$/i.test(k))) throw new HttpError(400, '附加字段不能覆盖模型、尺寸、提示词、数量或参考图');
    const key = sha256(JSON.stringify([j.providerId,j.model,j.prompt,j.negativePrompt,j.references,j.refRoles,j.size,j.quality,j.n,Object.entries(j.extra || {}).sort()]));
    if (recent.some(x => (requestId && x.requestId === requestId) || (x.key === key && now-x.time < 30000)) || pending.some(x => x.key === key) || d.tasks.some(t => t.chargeKey === key && ['queued','running'].includes(t.status))) throw new HttpError(409, '已拦截重复生图，请先查看任务和账单。相同参数至少间隔 30 秒且上一任务需结束。');
    j.chargeKey = key;
    j.maxRetries = 0;
    pending.push({key,time:now,requestId});
  }
  if (pending.length) d.chargeGuard = recent.concat(pending);
}

function enqueue(payload) {
  const d = db();
  if (!payload || !Array.isArray(payload.jobs) || !payload.jobs.length) throw new HttpError(400, 'jobs 不能为空');
  if (payload.jobs.length > 64) throw new HttpError(400, '单次提交任务过多（上限 64）');
  const projectId = d.projects.some((p) => p.id === payload.projectId) ? payload.projectId : d.projects[0] && d.projects[0].id;
  if (!projectId) throw new HttpError(400, '没有可用项目');
  let canvasId = payload.canvasId || null;
  if (canvasId && !d.canvases.some((c) => c.id === canvasId)) canvasId = null;
  const batchId = uid('b');
  const now = Date.now();
  const jobs = payload.jobs.map((j) => normalizeJob(j, { batchId, projectId, canvasId }));
  guardCharge(jobs, d, typeof payload.requestId === 'string' ? payload.requestId.slice(0,100) : '');
  const tasks = jobs.map((j) => ({
    id: uid('t'),
    ...j,
    status: 'queued',
    attempts: 0,
    results: [],
    errors: [],
    logs: [],
    error: null,
    cost: null,
    costSource: null,
    currency: 'USD',
    createdAt: now,
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    queueWaitMs: null,
    callDurationMs: null,
    retriedFrom: null,
    retriedBy: null,
  }));

  // prompt history: one entry per distinct prompt + params + refs
  const groups = new Map();
  tasks.forEach((t) => {
    const key = [t.prompt, t.negativePrompt, t.mode, t.references.join(','), JSON.stringify(t.refRoles), t.ratio, t.resolution, t.quality || '', t.n, t.category, JSON.stringify(t.extra || {}), t.providerId].join('|');
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  });
  const entries = [];
  for (const [, group] of groups) {
    const t0 = group[0];
    const entry = {
      id: uid('h'),
      projectId,
      prompt: t0.prompt,
      negativePrompt: t0.negativePrompt,
      mode: t0.mode,
      references: t0.references, refRoles: t0.refRoles,
      ratio: t0.ratio,
      resolution: t0.resolution,
      sizes: [...new Set(group.map((t) => t.size).filter(Boolean))],
      quality: t0.quality,
      n: t0.n,
      category: t0.category,
      extra: t0.extra,
      providerId: t0.providerId,
      providerName: t0.providerName,
      models: [...new Set(group.map((t) => t.model))],
      modelSizes: Object.fromEntries(group.map((t) => [t.model, t.size || null])),
      taskIds: group.map((t) => t.id),
      createdAt: now,
    };
    d.promptHistory.push(entry);
    entries.push(entry);
    events.emit('history', entry);
  }
  store.pruneHistory();
  d.tasks.push(...tasks);
  store.pruneTasks();
  store.save();
  for (const t of tasks) emitTask(t);
  store.addLog('info', 'queue', `新增 ${tasks.length} 个任务（${tasks.map((t) => t.model).filter((v, i, a) => a.indexOf(v) === i).join('、')}）`);
  events.emit('refresh', { what: 'history' });
  setImmediate(pump);
  return { batchId, tasks, historyEntry: entries[0] || null, historyEntries: entries };
}

/* --------------------------------- pump --------------------------------- */
function providerLimit(provider) {
  return Math.max(1, Math.min(16, Number(provider && provider.concurrency) || 8));
}

function pickNext() {
  const d = db();
  const concurrency = Math.max(1, Math.min(16, Number(d.settings.concurrency) || 1));
  if (running.size >= concurrency) return null;
  const perProv = {};
  for (const r of running.values()) perProv[r.providerId] = (perProv[r.providerId] || 0) + 1;
  for (const t of d.tasks) {
    if (t.status !== 'queued') continue;
    const prov = d.providers.find((p) => p.id === t.providerId);
    if (!prov) {
      t.status = 'failed';
      t.error = '服务商已被删除，无法执行';
      t.finishedAt = Date.now();
      t.durationMs = 0;
      pushLog(t, 'error', t.error);
      store.save();
      emitTask(t);
      continue;
    }
    if ((perProv[t.providerId] || 0) >= providerLimit(prov)) continue;
    return t;
  }
  return null;
}

function pump() {
  for (;;) {
    const next = pickNext();
    if (!next) break;
    startTask(next);
  }
}

function startTask(task) {
  task.status = 'running';
  task.startedAt = Date.now();
  task.queueWaitMs = task.startedAt - task.createdAt;
  pushLog(task, 'info', `开始执行（排队 ${(task.queueWaitMs / 1000).toFixed(1)}s，最多尝试 ${1 + task.maxRetries} 次）`);
  const ac = new AbortController();
  running.set(task.id, { abort: ac, providerId: task.providerId });
  store.save();
  emitTask(task);
  setImmediate(() => {
    runTask(task, ac.signal)
      .catch((e) => {
        console.error('[queue] unexpected runTask error', e);
        if (running.has(task.id)) finishTask(task, 'failed', '内部错误: ' + e.message);
      })
      .finally(() => {
        if (running.has(task.id)) { running.delete(task.id); pump(); }
      });
  });
}

/* ------------------------------ result save ------------------------------ */
function saveResultAsset(task, buf, item, index, expectedImages) {
  const check = inspectImage(buf);
  if (!check.ok) throw new Error(`图片校验失败：${check.error}`);
  const d = db();
  if (task.size && task.size !== check.width+'x'+check.height) pushLog(task,'warn','请求 '+task.size+'，实际返回 '+check.width+'x'+check.height+'，已保留原图');
  const id = uid('a');
  const filename = `${id}.${check.ext}`;
  const relPath = store.writeAssetFile(task.projectId, filename, buf, 'image');
  const share = task.cost != null ? round(task.cost / Math.max(1, expectedImages), 6) : null;
  const asset = {
    id,
    projectId: task.projectId,
    category: task.category || 'char',
    kind: 'image',
    title: '',
    filename,
    relPath,
    mime: check.mime,
    ext: check.ext,
    bytes: buf.length,
    width: check.width,
    height: check.height,
    sha256: sha256(buf),
    validation: { format: check.format, verified: check.verified, warnings: check.warnings, checkedAt: Date.now() },
    source: 'generated',
    origin: item.b64_json != null ? 'base64' : 'url',
    originUrl: item.url ? String(item.url).slice(0, 600) : null,
    prompt: task.prompt,
    negativePrompt: task.negativePrompt || '',
    revisedPrompt: item.revised_prompt || null,
    providerId: task.providerId,
    providerName: task.providerName,
    model: task.model,
    mode: task.mode,
    references: task.references, refRoles: task.refRoles,
    params: { references: task.references, refRoles: task.refRoles, ratio: task.ratio, resolution: task.resolution, size: task.size, quality: task.quality, n: task.n, extra: task.extra || null },
    cost: share,
    costSource: task.costSource || null,
    currency: task.currency || 'USD',
    durationMs: task.startedAt ? Date.now() - task.startedAt : null,
    callDurationMs: task.callDurationMs || null,
    taskId: task.id,
    batchId: task.batchId,
    createdAt: Date.now(),
    placedCanvasId: null,
  };
  d.assets.push(asset);
  events.emit('asset', asset);
  store.save();
  return asset;
}

async function resolveItemBuffer(item, provider, signal, task) {
  if (item.b64_json != null) return providers.decodeBase64Image(item.b64_json);
  if (item.url) {
    let r;
    try { r = await providers.downloadBuffer(item.url, { provider, signal }); }
    catch (e) {
      if (!e.retryable || signal.aborted) throw e;
      pushLog(task,'warn','仅重试下载，不会重新生图');
      r = await providers.downloadBuffer(item.url, {provider,signal});
    }
    pushLog(task, 'info', `[url] 已下载结果图片 ${(r.buf.length / 1024).toFixed(1)}KB（${r.url.slice(0, 120)}）`);
    return r.buf;
  }
  throw new Error('接口返回项缺少 b64_json 与 url');
}

/* -------------------------------- runner -------------------------------- */
async function runTask(task, signal) {
  const d = db();
  const provider = d.providers.find((p) => p.id === task.providerId);
  if (!provider) return finishTask(task, 'failed', '服务商已被删除，无法执行');

  let refs = [];
  if (task.mode === 'i2i') {
    for (const refId of task.references || []) {
      const a = d.assets.find((x) => x.id === refId);
      if (!a) return finishTask(task, 'failed', `参考图不存在或已删除: ${refId}`);
      try {
        refs.push({ buf: fs.readFileSync(store.assetAbsPath(a)), mime: a.mime, filename: `${a.id}.${a.ext || IMAGE_EXT[a.ext] || 'png'}` });
      } catch (e) {
        return finishTask(task, 'failed', `读取参考图文件失败: ${refId} (${e.message})`);
      }
    }
  }

  const maxAttempts = provider.type === 'mock' ? 1 + task.maxRetries : 1;
  const roles = (task.refRoles || []).map((role,i) => role ? '参考图' + (i+1) + '：' + role : '').filter(Boolean);
  let lastErr = null;

  while (task.attempts < maxAttempts) {
    if (signal.aborted) return finishTask(task, 'canceled', '任务已取消');
    task.attempts++;
    pushLog(task, 'info', `第 ${task.attempts}/${maxAttempts} 次调用 · ${provider.name} · ${task.model} · ${task.mode === 'i2i' ? `图生图（${refs.length} 张参考图）` : '文生图'}${task.size ? ' · ' + task.size : ''}`);
    emitTask(task);
    store.save();
    const attemptStart = Date.now();
    try {
      if (provider.type !== 'mock') store.saveNow(); // persist dispatch before a billable POST
      const resp = await providers.generateOnce({
        provider,
        model: task.model,
        mode: task.mode,
        prompt: [task.prompt, ...roles].join('\n'),
        negativePrompt: task.negativePrompt,
        size: task.size || undefined,
        quality: task.quality || undefined,
        n: task.n,
        refs,
        extra: task.extra || undefined,
        signal,
      });
      task.callDurationMs = Date.now() - attemptStart;
      if (resp.requestId) pushLog(task,'info','服务商请求 ID: ' + resp.requestId);
      task.cost = resp.cost;
      task.costSource = resp.costSource;
      const items = resp.items;
      pushLog(task, 'info', `接口返回 ${items.length} 项，耗时 ${(task.callDurationMs / 1000).toFixed(2)}s` + (resp.cost != null ? `，费用 ${resp.cost} ${task.currency}（${resp.costSource === 'estimate' ? '按单价估算' : '接口返回'}）` : '，接口未返回计费数据'));

      const expected = Math.max(items.length, task.n);
      let ok = 0;
      const failMsgs = [];
      for (let i = 0; i < items.length; i++) {
        if (signal.aborted) return finishTask(task, 'canceled', '任务已取消');
        const item = items[i];
        try {
          const buf = await resolveItemBuffer(item, provider, signal, task);
          const asset = saveResultAsset(task, buf, item, i, expected);
          task.results.push(asset.id);
          ok++;
          pushLog(task, 'info', `已保存 ${asset.filename} · ${asset.validation.format.toUpperCase()} ${asset.width || '?'}×${asset.height || '?'} · ${(asset.bytes / 1024).toFixed(1)}KB · ${asset.origin === 'base64' ? 'Base64 解码' : 'URL 下载'} · 校验通过（${asset.validation.verified === 'full' ? '结构解码' : '仅文件头'}）`);
          emitTask(task);
          store.save();
        } catch (e) {
          if (e instanceof providers.ProviderError && e.canceled) return finishTask(task, 'canceled', '任务已取消');
          failMsgs.push(e.message);
          pushLog(task, 'error', `第 ${i + 1} 张处理失败: ${e.message}`);
        }
      }
      task.errors = failMsgs;
      if (ok === 0) {
        lastErr = new providers.ProviderError('返回的图片全部未通过校验: ' + failMsgs.join('；'), { retryable: false });
        pushLog(task, 'error', lastErr.message);
        break;
      }
      const partial = failMsgs.length > 0 || items.length < task.n;
      if (partial) {
        const missing = Math.max(0, task.n - ok);
        return finishTask(task, 'partial', `${ok} 张成功，${failMsgs.length ? failMsgs.length + ' 张失败' : ''}${missing ? (failMsgs.length ? '，' : '') + missing + ' 张未返回' : ''}`);
      }
      return finishTask(task, 'succeeded', null);
    } catch (e) {
      lastErr = e;
      if ((e instanceof providers.ProviderError && e.canceled) || signal.aborted) {
        return finishTask(task, 'canceled', '任务已取消');
      }
      const retryable = e instanceof providers.ProviderError ? e.retryable : false;
      pushLog(task, 'error', `第 ${task.attempts} 次调用失败: ${e.message}` + (e.bodySnippet ? ` · 响应片段: ${e.bodySnippet}` : ''));
      const hasMore = task.attempts < maxAttempts;
      if (retryable && hasMore) {
        const delay = Math.min(9000, (e.retryAfterMs != null ? e.retryAfterMs : 800 * 2 ** (task.attempts - 1))) + Math.floor(Math.random() * 150);
        pushLog(task, 'warn', `可重试错误，${(delay / 1000).toFixed(1)}s 后自动重试（第 ${task.attempts + 1}/${maxAttempts} 次）`);
        emitTask(task);
        store.save();
        try {
          await providers.sleepAbortable(delay, signal);
        } catch (ce) {
          return finishTask(task, 'canceled', '任务已取消');
        }
        continue;
      }
      if (retryable && !hasMore) pushLog(task, 'warn', '已达最大重试次数，任务失败');
      break;
    }
  }
  return finishTask(task, 'failed', lastErr ? lastErr.message : '未知错误');
}

function finishTask(task, status, error) {
  if (!running.has(task.id) && ['succeeded', 'failed', 'canceled', 'partial'].includes(task.status)) {
    // already finalized
    return;
  }
  if (status !== 'succeeded' && task.attempts && db().providers.find(p => p.id === task.providerId)?.type !== 'mock') error = (error || '') + ' · 可能已计费，请核对账单后再提交';
  task.status = status;
  task.error = error || null;
  task.finishedAt = Date.now();
  task.durationMs = task.startedAt ? task.finishedAt - task.startedAt : 0;
  if (task.cost != null) {
    const withCost = task.results.map((id) => db().assets.find((a) => a.id === id)).filter(Boolean);
    if (withCost.length) {
      const share = round(task.cost / Math.max(withCost.length, task.n), 6);
      for (const a of withCost) { a.cost = share; a.costSource = task.costSource; }
    }
  }
  pushLog(task, status === 'succeeded' ? 'info' : 'warn', `任务${status === 'succeeded' ? '完成' : status === 'canceled' ? '已取消' : status === 'partial' ? '部分完成' : '失败'}${error ? '：' + error : ''}（耗时 ${(task.durationMs / 1000).toFixed(2)}s，成功 ${task.results.length}/${task.n} 张）`);
  running.delete(task.id);
  store.save();
  emitTask(task);
  store.addLog(status === 'succeeded' ? 'info' : status === 'canceled' ? 'warn' : 'error', 'task', `${task.providerName} · ${task.model} · ${status}${error ? ' · ' + error : ''}`, { taskId: task.id });
  setImmediate(pump);
}

/* ------------------------------- controls ------------------------------- */
function retryTask(id) {
  const d = db();
  const src = d.tasks.find((t) => t.id === id);
  if (!src) throw new HttpError(404, '任务不存在');
  if (!['failed', 'partial', 'canceled'].includes(src.status)) throw new HttpError(400, '只有失败、部分成功或已取消的任务可以重试');
  const okCount = src.results.length;
  const remaining = src.status === 'partial' ? Math.max(1, src.n - okCount) : src.n;
  const nt = {
    id: uid('t'),
    batchId: uid('b'),
    projectId: src.projectId,
    canvasId: src.canvasId,
    category: src.category,
    providerId: src.providerId,
    providerName: src.providerName,
    model: src.model,
    mode: src.mode,
    prompt: src.prompt,
    negativePrompt: src.negativePrompt,
    ratio: src.ratio,
    resolution: src.resolution,
    size: src.size,
    quality: src.quality,
    n: remaining,
    extra: src.extra,
    maxRetries: src.maxRetries,
    references: src.references.slice(), refRoles: src.refRoles || src.references.map(() => ''),
    place: src.place ? { x: src.place.x + (src.status === 'partial' ? okCount * CELL : src.n * CELL), y: src.place.y, cols: src.place.cols, anchorNodeId: src.place.anchorNodeId || null } : null,
    status: 'queued',
    attempts: 0,
    results: [],
    errors: [],
    logs: [logEntry('info', `重试自任务 ${src.id}（原状态 ${src.status}，本次请求 ${remaining} 张）`)],
    error: null,
    cost: null,
    costSource: null,
    currency: src.currency || 'USD',
    createdAt: Date.now(),
    startedAt: null,
    finishedAt: null,
    durationMs: null,
    queueWaitMs: null,
    callDurationMs: null,
    retriedFrom: src.id,
    retriedBy: null,
  };
  guardCharge([nt],d,'');
  src.retriedBy = nt.id;
  if (src.status !== 'partial' && src.status !== 'canceled') { /* keep src.error for reference */ }
  d.tasks.push(nt);
  store.pruneTasks();
  store.save();
  emitTask(src);
  emitTask(nt);
  store.addLog('info', 'queue', `手动重试任务 ${src.id} → ${nt.id}（${remaining} 张）`);
  setImmediate(pump);
  return nt;
}

function cancelTask(id) {
  const d = db();
  const t = d.tasks.find((x) => x.id === id);
  if (!t) throw new HttpError(404, '任务不存在');
  if (t.status === 'queued') {
    t.status = 'canceled';
    t.error = '已取消（排队中）';
    t.finishedAt = Date.now();
    t.durationMs = 0;
    pushLog(t, 'warn', '任务在排队阶段被取消');
    store.save();
    emitTask(t);
    setImmediate(pump);
    return t;
  }
  if (t.status === 'running') {
    const entry = running.get(t.id);
    pushLog(t, 'warn', '收到取消请求，正在中止…');
    emitTask(t);
    if (entry) entry.abort.abort();
    return t;
  }
  throw new HttpError(400, '任务已结束，无法取消');
}

function dismissTask(id) {
  const d = db();
  const i = d.tasks.findIndex((t) => t.id === id);
  if (i < 0) throw new HttpError(404, '任务不存在');
  const t = d.tasks[i];
  if (['queued', 'running'].includes(t.status)) throw new HttpError(400, '任务尚未结束，请先取消');
  d.tasks.splice(i, 1);
  store.save();
  events.emit('task-removed', { id });
  return { ok: true };
}

function clearFinished() {
  const d = db();
  const ids = [];
  d.tasks = d.tasks.filter((t) => {
    if (['succeeded', 'failed', 'canceled', 'partial'].includes(t.status)) { ids.push(t.id); return false; }
    return true;
  });
  store.save();
  events.emit('tasks-removed', { ids });
  return { removed: ids.length };
}

/** Call once at boot: tasks that were running when the process died can never finish. */
function recover() {
  const d = db();
  let n = 0;
  for (const t of d.tasks) {
    if (t.status === 'running' || (t.status === 'queued' && d.providers.find(p=>p.id===t.providerId)?.type !== 'mock')) {
      t.status = 'failed';
      t.error = '服务重启中断，未重新提交，请先核对账单';
      t.finishedAt = Date.now();
      t.durationMs = t.startedAt ? t.finishedAt - t.startedAt : 0;
      pushLog(t, 'error', '服务重启：上次运行中的任务被中断');
      events.emit('task', t);
      n++;
    }
  }
  if (n) store.save();
  setImmediate(pump);
  return n;
}

function runningCount() { return running.size; }
function isRunning(id) { return running.has(id); }

module.exports = {
  enqueue, pump, retryTask, cancelTask, dismissTask, clearFinished, recover,
  runningCount, isRunning, saveResultAsset, normalizeJob, CELL,
};
