'use strict';
/** Validate and persist an imported media buffer (uploads, CozyClay exports/captures) as an asset. */
const store = require('./store');
const events = require('./events');
const { inspectImage, inspectVideo, inspectAudio, inspectText } = require('./imagecheck');
const { HttpError, uid, sha256 } = require('./util');

const VALIDATORS = { image: inspectImage, audio: inspectAudio, video: inspectVideo, text: inspectText };
const LABELS = { image: '图片', video: '视频', audio: '音频', text: '文本' };

function validateAssetCategory(projectId, categoryId, kind) {
  const category = store.getCategory(projectId, categoryId);
  if (!category || category.special) throw new HttpError(400, '目标项目中没有该素材目录');
  if ((category.media === 'video') !== (kind === 'video')) throw new HttpError(400, '素材类型与目标目录不匹配');
}

function defaultCategoryId(projectId, kind) {
  if (kind === 'video') {
    const video = store.getCategories(projectId).find((c) => !c.special && (c.media === 'video' || c.id === 'video'));
    return video ? video.id : 'video';
  }
  const list = store.getCategories(projectId).filter((c) => !c.special && c.media !== 'video');
  return (list.find((c) => c.id === 'char') || list[0])?.id || 'char';
}

function importAssetBuffer({
  projectId, buf, rawName = 'upload', kindHint = null, category = null,
  source = 'upload', origin = 'upload', title = null, extra = null, logMessage = null,
}) {
  const d = store.getDb();
  if (!d.projects.some((p) => p.id === projectId)) throw new HttpError(400, '目标项目不存在');
  if (!Buffer.isBuffer(buf) || !buf.length) throw new HttpError(400, '导入内容为空');
  if (kindHint && (typeof kindHint !== 'string' || !Object.hasOwn(VALIDATORS, kindHint))) throw new HttpError(400, '不支持的素材类型');
  const name = String(rawName || 'upload').slice(-255);
  const baseName = name.replace(/\.[^.]+$/, '') || 'upload';
  const candidates = kindHint ? [kindHint] : /\.(txt|md)$/i.test(name) ? ['text'] : ['image', 'audio', 'video'];
  let kind = null; let chk = null;
  for (const candidate of candidates) {
    chk = VALIDATORS[candidate](buf, name);
    if (chk.ok) { kind = candidate; break; }
  }
  if (!chk || !chk.ok) throw new HttpError(400, `文件校验失败：${chk && chk.error ? chk.error : '不是受支持的媒体文件'}`);
  const categoryId = category || defaultCategoryId(projectId, kind);
  validateAssetCategory(projectId, categoryId, kind);
  const id = uid('a');
  const filename = `${id}.${chk.ext}`;
  const relPath = store.writeAssetFile(projectId, filename, buf, kind);
  const asset = {
    id, projectId, category: categoryId, kind, title: String(title != null ? title : baseName).slice(0, 120), filename, relPath,
    mime: chk.mime, ext: chk.ext, bytes: buf.length, width: chk.width ?? null, height: chk.height ?? null, sha256: sha256(buf),
    validation: { format: chk.format || chk.ext, verified: chk.verified, warnings: chk.warnings || ['已校验文件头'], checkedAt: Date.now() },
    ...(kind === 'text' ? { text: chk.text } : {}),
    source, origin, originUrl: null, originalName: name,
    prompt: '', negativePrompt: '', revisedPrompt: null,
    providerId: null, providerName: null, model: null, mode: null, params: null,
    cost: null, costSource: null, currency: 'USD', durationMs: null, callDurationMs: null,
    taskId: null, batchId: null, createdAt: Date.now(), placedCanvasId: null,
    ...(extra || {}),
  };
  d.assets.push(asset);
  store.save();
  events.emit('asset', asset);
  store.addLog('info', 'asset', logMessage || `导入${LABELS[kind]} ${asset.filename}（${(buf.length / 1024).toFixed(1)}KB，校验通过）`);
  return asset;
}

module.exports = { importAssetBuffer, validateAssetCategory, defaultCategoryId, VALIDATORS };
