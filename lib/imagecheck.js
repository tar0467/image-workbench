'use strict';
/**
 * Server-side image validation. No native dependencies.
 *
 * 1) Magic bytes: identify the real format (never trust Content-Type / file extension).
 * 2) Structural decode check:
 *    - PNG : every chunk CRC-32 verified, IHDR sanity, IDAT inflate + scanline length check
 *    - JPEG: marker walk, SOF frame header (dimensions/components), SOS present, EOI present
 *    - WebP: RIFF size, VP8 / VP8L / VP8X headers parsed for dimensions
 *    - GIF : block walk (extensions / image descriptors / LZW sub-blocks), trailer present
 *    - BMP : header + pixel offset sanity
 *    - AVIF/HEIC: header (ftyp brand) only — flagged as verified:"header"
 */
const zlib = require('zlib');
const { crc32 } = require('./crc32');
const { MIME_BY_EXT } = require('./util');

const FORMATS = {
  png: { mime: 'image/png', ext: 'png' },
  jpeg: { mime: 'image/jpeg', ext: 'jpg' },
  webp: { mime: 'image/webp', ext: 'webp' },
  gif: { mime: 'image/gif', ext: 'gif' },
  bmp: { mime: 'image/bmp', ext: 'bmp' },
  avif: { mime: 'image/avif', ext: 'avif' },
  heic: { mime: 'image/heic', ext: 'heic' },
};

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function detectFormat(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIG)) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (/^GIF8[79]a$/.test(buf.subarray(0, 6).toString('latin1'))) return 'gif';
  if (buf[0] === 0x42 && buf[1] === 0x4d) return 'bmp';
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('latin1');
    if (/^(avif|avis)$/i.test(brand)) return 'avif';
    if (/^(heic|heix|hevc|hevx|heim|heis|mif1|msf1)$/i.test(brand)) return 'heic';
  }
  return null;
}

function fail(error, format) {
  return { ok: false, error, format: format || null };
}

/* ------------------------------- PNG ------------------------------- */
function checkPng(buf) {
  if (buf.length < 45) return fail('PNG 数据过短', 'png');
  let off = 8;
  let ihdr = null;
  const idat = [];
  let seenIEND = false;
  let first = true;
  let chunkCount = 0;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.subarray(off + 4, off + 8).toString('latin1');
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    if (len > buf.length || dataEnd + 4 > buf.length) return fail(`PNG 数据块 ${type} 被截断`, 'png');
    const crcGiven = buf.readUInt32BE(dataEnd);
    const crcCalc = crc32(buf, off + 4, dataEnd) >>> 0;
    if (crcGiven !== crcCalc) return fail(`PNG 数据块 ${type} CRC 校验失败（数据损坏）`, 'png');
    if (!/^[A-Za-z]{4}$/.test(type)) return fail('PNG 数据块类型非法', 'png');
    if (first && type !== 'IHDR') return fail('PNG 缺少 IHDR 头', 'png');
    first = false;
    chunkCount++;
    const data = buf.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      if (len !== 13) return fail('PNG IHDR 长度非法', 'png');
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
      const validDepth = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!ihdr.width || !ihdr.height) return fail('PNG 尺寸为 0', 'png');
      if (ihdr.width > 20000 || ihdr.height > 20000) return fail('PNG 尺寸异常过大', 'png');
      if (!validDepth[ihdr.colorType] || !validDepth[ihdr.colorType].includes(ihdr.bitDepth)) return fail('PNG 位深/颜色类型非法', 'png');
      if (ihdr.compression !== 0 || ihdr.filter !== 0 || ![0, 1].includes(ihdr.interlace)) return fail('PNG 头部字段非法', 'png');
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      if (len !== 0) return fail('PNG IEND 长度非法', 'png');
      seenIEND = true;
      break;
    }
    off = dataEnd + 4;
  }
  if (!ihdr) return fail('PNG 缺少 IHDR 头', 'png');
  if (!idat.length) return fail('PNG 缺少 IDAT 像素数据', 'png');
  if (!seenIEND) return fail('PNG 缺少 IEND 结束块（文件可能被截断）', 'png');
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ihdr.colorType];
  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idat));
  } catch (e) {
    return fail('PNG 像素数据无法解压（' + (e.code || e.message) + '）', 'png');
  }
  if (ihdr.interlace === 0) {
    const rowBytes = Math.ceil((ihdr.width * channels * ihdr.bitDepth) / 8);
    const expected = ihdr.height * (rowBytes + 1);
    if (raw.length !== expected) return fail(`PNG 像素数据长度异常（${raw.length} ≠ ${expected}）`, 'png');
    for (let y = 0; y < ihdr.height; y++) {
      const f = raw[y * (rowBytes + 1)];
      if (f > 4) return fail(`PNG 扫描行滤波类型非法（第 ${y} 行）`, 'png');
    }
  } else if (raw.length === 0) {
    return fail('PNG 像素数据为空', 'png');
  }
  return { ok: true, width: ihdr.width, height: ihdr.height, verified: 'full' };
}

/* ------------------------------- JPEG ------------------------------ */
function isSOF(marker) {
  return (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7) ||
         (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
}

function checkJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return fail('JPEG 文件头非法', 'jpeg');
  let off = 2;
  let sof = null;
  let sos = false;
  let eoi = false;
  let guard = 0;
  while (off < buf.length && guard++ < 10000) {
    if (buf[off] !== 0xff) {
      const next = buf.indexOf(0xff, off);
      if (next < 0) break;
      off = next;
      continue;
    }
    while (off < buf.length && buf[off] === 0xff) off++;
    if (off >= buf.length) break;
    const marker = buf[off++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9) { eoi = true; break; }
    if (off + 2 > buf.length) return fail('JPEG 段被截断', 'jpeg');
    const len = buf.readUInt16BE(off);
    if (len < 2 || off + len > buf.length) return fail('JPEG 段长度非法或被截断', 'jpeg');
    if (isSOF(marker)) {
      if (len < 8) return fail('JPEG SOF 帧头过短', 'jpeg');
      const precision = buf[off + 2];
      const h = buf.readUInt16BE(off + 3);
      const w = buf.readUInt16BE(off + 5);
      const ncomp = buf[off + 7];
      if (![8, 12, 16].includes(precision)) return fail('JPEG 采样精度非法', 'jpeg');
      if (!w || !h) return fail('JPEG 尺寸为 0', 'jpeg');
      if (![1, 3, 4].includes(ncomp)) return fail('JPEG 分量数非法', 'jpeg');
      if (len < 8 + ncomp * 3) return fail('JPEG SOF 帧头不完整', 'jpeg');
      if (!sof) sof = { width: w, height: h };
    }
    if (marker === 0xda) {
      sos = true;
      const idx = buf.lastIndexOf(Buffer.from([0xff, 0xd9]));
      eoi = idx > off;
      break;
    }
    off += len;
  }
  if (!sof) return fail('JPEG 缺少 SOF 帧头', 'jpeg');
  if (!sos) return fail('JPEG 缺少 SOS 扫描数据', 'jpeg');
  if (!eoi) return fail('JPEG 缺少 EOI 结束标记（文件可能被截断）', 'jpeg');
  return { ok: true, width: sof.width, height: sof.height, verified: 'full' };
}

/* ------------------------------- WebP ------------------------------ */
function checkWebp(buf) {
  if (buf.length < 20) return fail('WebP 数据过短', 'webp');
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < 12 || riffSize + 8 > buf.length) return fail('WebP RIFF 长度超出文件（文件可能被截断）', 'webp');
  let off = 12;
  let dims = null;
  let hasImage = false;
  let guard = 0;
  while (off + 8 <= buf.length && guard++ < 64) {
    const fourcc = buf.subarray(off, off + 4).toString('latin1');
    const size = buf.readUInt32LE(off + 4);
    const d = off + 8;
    if (d + size > buf.length) return fail(`WebP 数据块 ${fourcc} 被截断`, 'webp');
    if (fourcc === 'VP8X') {
      if (size < 10) return fail('WebP VP8X 数据块非法', 'webp');
      const w = 1 + (buf[d + 4] | (buf[d + 5] << 8) | (buf[d + 6] << 16));
      const h = 1 + (buf[d + 7] | (buf[d + 8] << 8) | (buf[d + 9] << 16));
      dims = { width: w, height: h };
    } else if (fourcc === 'VP8 ') {
      if (size < 10) return fail('WebP VP8 数据块过短', 'webp');
      if (!(buf[d + 3] === 0x9d && buf[d + 4] === 0x01 && buf[d + 5] === 0x2a)) return fail('WebP VP8 帧头非法', 'webp');
      hasImage = true;
      if (!dims) {
        const w = buf.readUInt16LE(d + 6) & 0x3fff;
        const h = buf.readUInt16LE(d + 8) & 0x3fff;
        dims = { width: w, height: h };
      }
    } else if (fourcc === 'VP8L') {
      if (size < 5) return fail('WebP VP8L 数据块过短', 'webp');
      if (buf[d] !== 0x2f) return fail('WebP VP8L 签名非法', 'webp');
      hasImage = true;
      if (!dims) {
        const b = buf.readUInt32LE(d + 1);
        dims = { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
      }
    } else if (fourcc === 'ANMF') {
      hasImage = true;
    }
    off = d + size + (size & 1);
  }
  if (!dims || !dims.width || !dims.height) return fail('WebP 缺少有效尺寸信息', 'webp');
  if (!hasImage) return fail('WebP 缺少图像数据', 'webp');
  return { ok: true, width: dims.width, height: dims.height, verified: 'full' };
}

/* ------------------------------- GIF ------------------------------- */
function checkGif(buf) {
  if (buf.length < 14) return fail('GIF 数据过短', 'gif');
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  if (!width || !height) return fail('GIF 尺寸为 0', 'gif');
  const packed = buf[10];
  let off = 13;
  if (packed & 0x80) off += 3 * (1 << ((packed & 7) + 1));
  let images = 0;
  let trailer = false;
  const skipSub = () => {
    for (;;) {
      if (off >= buf.length) throw new Error('GIF 数据块被截断');
      const n = buf[off++];
      if (n === 0) break;
      off += n;
      if (off > buf.length) throw new Error('GIF 子数据块被截断');
    }
  };
  try {
    if (off > buf.length) throw new Error('GIF 全局调色板被截断');
    let guard = 0;
    while (off < buf.length && guard++ < 100000) {
      const b = buf[off++];
      if (b === 0x3b) { trailer = true; break; }
      if (b === 0x2c) {
        if (off + 9 > buf.length) throw new Error('GIF 图像描述符被截断');
        const lp = buf[off + 8];
        off += 9;
        if (lp & 0x80) off += 3 * (1 << ((lp & 7) + 1));
        if (off >= buf.length) throw new Error('GIF 缺少 LZW 最小编码长度');
        off += 1;
        skipSub();
        images++;
      } else if (b === 0x21) {
        if (off >= buf.length) throw new Error('GIF 扩展块被截断');
        off += 1;
        skipSub();
      } else {
        throw new Error('GIF 遇到未知数据块 0x' + b.toString(16));
      }
    }
  } catch (e) {
    return fail(e.message, 'gif');
  }
  if (!images) return fail('GIF 缺少图像数据', 'gif');
  if (!trailer) return fail('GIF 缺少结束标记（文件可能被截断）', 'gif');
  return { ok: true, width, height, verified: 'full' };
}

/* ------------------------------- BMP ------------------------------- */
function checkBmp(buf) {
  if (buf.length < 26) return fail('BMP 数据过短', 'bmp');
  const offBits = buf.readUInt32LE(10);
  const dibSize = buf.readUInt32LE(14);
  if (offBits < 14 + 12 || offBits >= buf.length) return fail('BMP 像素数据偏移非法', 'bmp');
  let width = 0;
  let height = 0;
  if (dibSize === 12) {
    width = buf.readUInt16LE(18);
    height = buf.readUInt16LE(20);
  } else if (dibSize >= 40 && buf.length >= 26) {
    width = buf.readInt32LE(18);
    height = Math.abs(buf.readInt32LE(22));
  } else {
    return fail('BMP 信息头类型不受支持', 'bmp');
  }
  if (!width || !height) return fail('BMP 尺寸为 0', 'bmp');
  return { ok: true, width, height, verified: 'full' };
}

/* ---------------------------- AVIF / HEIC --------------------------- */
function checkFtypOnly(buf, fmt) {
  const boxSize = buf.readUInt32BE(0);
  if (boxSize < 16 || boxSize > buf.length) return fail('AVIF/HEIC 文件头不完整', fmt);
  if (buf.length < boxSize + 8) return fail('AVIF/HEIC 数据过短', fmt);
  return { ok: true, width: null, height: null, verified: 'header' };
}

/**
 * @param {Buffer} buf
 * @returns {{ok:true, format:string, mime:string, ext:string, width:number|null, height:number|null,
 *            verified:'full'|'header', warnings:string[]} | {ok:false, error:string, format:string|null}}
 */
function inspectImage(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return fail('图片数据为空');
  if (buf.length > 128 * 1024 * 1024) return fail('图片数据超过 128MB 限制');
  const format = detectFormat(buf);
  if (!format) return fail('文件头不是受支持的图片格式（PNG / JPEG / WebP / GIF / BMP / AVIF）');
  let r;
  switch (format) {
    case 'png': r = checkPng(buf); break;
    case 'jpeg': r = checkJpeg(buf); break;
    case 'webp': r = checkWebp(buf); break;
    case 'gif': r = checkGif(buf); break;
    case 'bmp': r = checkBmp(buf); break;
    default: r = checkFtypOnly(buf, format); break;
  }
  if (!r.ok) return fail(r.error, format);
  const meta = FORMATS[format];
  const warnings = [];
  if (r.verified === 'header') warnings.push(`${format.toUpperCase()} 仅校验了文件头与封装盒，未校验像素解码`);
  return {
    ok: true,
    format,
    mime: meta.mime,
    ext: meta.ext,
    width: r.width,
    height: r.height,
    verified: r.verified,
    warnings,
  };
}

const VIDEO_MAGIC = [
  { ext: 'mp4', mime: 'video/mp4', test: (b) => b.length > 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' },
  { ext: 'webm', mime: 'video/webm', test: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
  { ext: 'mkv', mime: 'video/x-matroska', test: (b) => b.length > 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3 },
];

function inspectVideo(buf, hintName) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return { ok: false, error: '视频数据为空或过短' };
  if (buf.length > 512 * 1024 * 1024) return { ok: false, error: '视频超过 512MB 限制' };
  for (const v of VIDEO_MAGIC) {
    if (v.test(buf)) {
      // webm/mkv share magic: decide by hint / EBML doc type search
      if (v.ext === 'webm' || v.ext === 'mkv') {
        const head = buf.subarray(0, 64).toString('latin1');
        const isWebm = /webm/i.test(head) || /\.webm$/i.test(hintName || '');
        return isWebm ? { ok: true, ext: 'webm', mime: 'video/webm', verified: 'header' } : { ok: true, ext: 'mkv', mime: 'video/x-matroska', verified: 'header' };
      }
      const brand = buf.subarray(8, 12).toString('latin1');
      if (/^(heic|heix|hevc|mif1|msf1|avif)$/i.test(brand)) return { ok: false, error: '这是图片（HEIC/AVIF），不是视频' };
      if (isAudioMp4(buf)) return fail('这是音频（M4A），不是视频');
      return { ok: true, ext: 'mp4', mime: 'video/mp4', verified: 'header' };
    }
  }
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 11).toString('latin1') === 'AVI') {
    return { ok: true, ext: 'avi', mime: 'video/x-msvideo', verified: 'header' };
  }
  return { ok: false, error: '文件头不是受支持的视频格式（MP4 / WebM / MKV）' };
}

// MP4 and M4A share brands. Inspect track handlers, skipping media payloads.
function isAudioMp4(buf) {
  if (buf.toString('latin1', 4, 8) !== 'ftyp') return false;
  let audio = false, video = false;
  function scan(start, end, depth) {
    for (let i = start; i + 8 <= end;) {
      let size = buf.readUInt32BE(i) || end - i;
      const type = buf.toString('latin1', i + 4, i + 8);
      let body = i + 8;
      if (size === 1) {
        if (body + 8 > end) return;
        size = Number(buf.readBigUInt64BE(body));
        body += 8;
      }
      if (i + size < body || i + size > end) return;
      if (type === ['moov', 'trak', 'mdia'][depth]) scan(body, i + size, depth + 1);
      if (depth === 3 && type === 'hdlr' && body + 12 <= i + size) {
        const handler = buf.toString('latin1', body + 8, body + 12);
        if (handler === 'soun') audio = true;
        if (handler === 'vide') video = true;
      }
      i += size;
    }
  }
  scan(0, buf.length, 0);
  return audio && !video;
}

function audioFormat(buf) {
  const magic = buf.toString('latin1', 0, 4);
  if (magic === 'RIFF' && buf.toString('latin1', 8, 12) === 'WAVE') {
    const end = buf.readUInt32LE(4) + 8;
    if (end > buf.length) return null;
    let fmt = false;
    for (let i = 12; i + 8 <= end;) {
      const type = buf.toString('latin1', i, i + 4);
      const size = buf.readUInt32LE(i + 4);
      if (i + 8 + size > end) return null;
      if (type === 'fmt ' && size >= 16 && buf.readUInt16LE(i + 10) && buf.readUInt32LE(i + 12)) fmt = true;
      if (type === 'data' && size && fmt) return 'wav';
      i += 8 + size + (size & 1);
    }
  }
  if (magic === 'OggS' && buf[4] === 0 && buf[26]) {
    const start = 27 + buf[26];
    if (/^(OpusHead|\x01vorbis|Speex   |\x7fFLAC)/.test(buf.toString('latin1', start, start + 8))) return 'ogg';
  }
  if (magic === 'fLaC' && buf.length > 42 && (buf[4] & 127) === 0 && buf.readUIntBE(5, 3) === 34) return 'flac';
  if (isAudioMp4(buf)) return 'm4a';
  // ID3 is metadata, not proof of audio. Check the following MPEG/ADTS frame.
  let i = 0;
  if (magic.startsWith('ID3')) {
    if (buf.length < 10 || buf.subarray(6, 10).some(n => n >= 128)) return null;
    i = 10 + buf.subarray(6, 10).reduce((size, n) => size * 128 + n, 0);
    if (buf[3] === 4 && (buf[5] & 16)) i += 10;
  }
  if (i + 7 > buf.length || buf[i] !== 255) return null;
  const flags = buf[i + 1], info = buf[i + 2];
  if ((flags & 0xf6) === 0xf0 && ((info >> 2) & 15) < 13) {
    const size = ((buf[i + 3] & 3) << 11) | (buf[i + 4] << 3) | (buf[i + 5] >> 5);
    if (size > 7 && i + size <= buf.length) return 'aac';
  }
  const version = (flags >> 3) & 3, bitrate = info >> 4, rate = (info >> 2) & 3;
  if ((flags & 0xe6) === 0xe2 && version !== 1 && bitrate && bitrate < 15 && rate < 3) {
    const kbps = (version === 3 ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]
      : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[bitrate];
    const size = Math.floor((version === 0 ? 288000 : 144000) * kbps / [44100,48000,32000][rate]) + ((info >> 1) & 1);
    if (i + size <= buf.length) return 'mp3';
  }
  return null;
}

function inspectAudio(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return fail('音频数据为空');
  if (buf.length > 128 * 1024 * 1024) return fail('音频超过 128MB 限制');
  const ext = audioFormat(buf);
  if (!ext) return fail('音频头无效或格式不支持（MP3 / WAV / M4A / OGG / FLAC / AAC）');
  return { ok: true, ext, mime: MIME_BY_EXT['.' + ext], verified: 'header' };
}

function inspectText(buf, name) {
  const ext = /\.(txt|md)$/i.exec(name || '')?.[1].toLowerCase();
  if (!ext) return fail('仅支持 TXT / MD 文本文件');
  if (!Buffer.isBuffer(buf) || buf.length > 1024 * 1024) return fail('文本文件须小于或等于 1MB');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buf); }
  catch { return fail('请将文本另存为 UTF-8 编码'); }
  if (!text.trim() || /[\x00-\x08\x0b\x0e-\x1f]/.test(text)) return fail('文本为空或含二进制数据');
  return { ok: true, ext, text, mime: MIME_BY_EXT['.' + ext].split(';')[0], verified: 'full', warnings: [] };
}

module.exports = { inspectImage, inspectVideo, inspectAudio, inspectText, detectFormat, FORMATS };
