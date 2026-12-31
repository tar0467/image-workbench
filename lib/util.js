'use strict';
const crypto = require('crypto');

class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || null;
  }
}

function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function round(n, digits = 6) {
  if (n == null || !Number.isFinite(n)) return null;
  const p = 10 ** digits;
  return Math.round(n * p) / p;
}

const IMAGE_EXT = {
  png: 'png', jpeg: 'jpg', webp: 'webp', gif: 'gif', bmp: 'bmp', avif: 'avif', heic: 'heic',
};

/**
 * Normalise a user supplied base URL so that `${base}/images/generations` works.
 * - strips trailing slashes / accidental endpoint suffix
 * - appends /v1 when no version-like trailing path segment exists
 */
function normalizeBaseUrl(raw) {
  let u = String(raw || '').trim().replace(/\/+$/, '');
  if (!u) throw new HttpError(400, 'Base URL 不能为空');
  if (!/^https?:\/\//i.test(u)) throw new HttpError(400, 'Base URL 需以 http:// 或 https:// 开头');
  u = u.replace(/\/(images\/(generations|edits)|models)$/i, '');
  let pathname = '';
  try {
    pathname = new URL(u).pathname.replace(/\/+$/, '');
  } catch (e) {
    throw new HttpError(400, 'Base URL 格式不正确');
  }
  if (!/\/v\d+[a-z0-9]*$/i.test(pathname)) u += '/v1';
  return u;
}

function originOf(u) {
  try { return new URL(u).origin; } catch (e) { return ''; }
}

function authHeaders(apiKey) {
  const key = String(apiKey || '').trim();
  return key ? { Authorization: `Bearer ${key}` } : {};
}

const MIME_BY_EXT = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
};

function snippet(text, max = 400) {
  const s = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max) + '…' : s;
}

module.exports = {
  HttpError, uid, sha256, sleep, round, IMAGE_EXT, normalizeBaseUrl, originOf, authHeaders,
  MIME_BY_EXT, snippet,
};
