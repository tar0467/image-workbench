'use strict';
/**
 * Minimal dependency-free PNG encoder + deterministic "poster" renderer used by the demo/mock provider.
 * The rendered images are real, decodable PNG files (8-bit RGB, filter 0, zlib).
 */
const zlib = require('zlib');
const { crc32 } = require('./crc32');

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'latin1');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgb) {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    const src = rgb.subarray ? rgb.subarray(y * stride, (y + 1) * stride) : rgb.slice(y * stride, (y + 1) * stride);
    Buffer.from(src.buffer, src.byteOffset, src.byteLength).copy(raw, y * (stride + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/* --------------------------- deterministic rng --------------------------- */
function hashStr(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hsl(h, s, l) {
  h = ((h % 360) + 360) % 360; s /= 100; l /= 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

/* ------------------------------- renderer -------------------------------- */
function renderMockImage(opts = {}) {
  const width = Math.max(64, Math.min(4096, Math.round(opts.width || 1024)));
  const height = Math.max(64, Math.min(4096, Math.round(opts.height || 1024)));
  const prompt = String(opts.prompt || '');
  const seed = hashStr(`${prompt}|${opts.seed || 0}|${width}x${height}`);
  const rng = mulberry32(seed);
  const data = new Uint8ClampedArray(width * height * 3);
  const W = width, H = height;

  const hue = seed % 360;
  const hue2 = (hue + 35 + Math.floor(rng() * 60)) % 360;
  const cTop = hsl(hue, 58, 16);
  const cBot = hsl(hue2, 72, 52);

  // 1) vertical gradient with a diagonal light sweep
  for (let y = 0; y < H; y++) {
    const ty = y / (H - 1);
    for (let x = 0; x < W; x++) {
      const t = Math.min(1, ty * 0.82 + (x / (W - 1)) * 0.18);
      const i = (y * W + x) * 3;
      data[i] = cTop[0] + (cBot[0] - cTop[0]) * t;
      data[i + 1] = cTop[1] + (cBot[1] - cTop[1]) * t;
      data[i + 2] = cTop[2] + (cBot[2] - cTop[2]) * t;
    }
  }

  const blend = (i, c, a) => {
    data[i] = data[i] + (c[0] - data[i]) * a;
    data[i + 1] = data[i + 1] + (c[1] - data[i + 1]) * a;
    data[i + 2] = data[i + 2] + (c[2] - data[i + 2]) * a;
  };

  const circle = (cx, cy, r, c, alpha, soft = 0) => {
    const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(W - 1, Math.ceil(cx + r));
    const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(H - 1, Math.ceil(cy + r));
    for (let y = y0; y <= y1; y++) {
      const dy = y + 0.5 - cy;
      for (let x = x0; x <= x1; x++) {
        const dx = x + 0.5 - cx;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d > r) continue;
        let a = alpha;
        if (soft > 0) {
          const t = (r - d) / soft;
          if (t <= 0) continue;
          a = alpha * Math.min(1, t);
        }
        blend((y * W + x) * 3, c, a);
      }
    }
  };

  const rect = (x0, y0, x1, y1, c, alpha) => {
    x0 = Math.max(0, Math.floor(x0)); y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(W, Math.ceil(x1)); y1 = Math.min(H, Math.ceil(y1));
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) blend((y * W + x) * 3, c, alpha);
  };

  const roundRect = (x, y, w, h, rad, c, alpha) => {
    rad = Math.min(rad, w / 2, h / 2);
    for (let yy = Math.floor(y); yy < Math.ceil(y + h); yy++) {
      for (let xx = Math.floor(x); xx < Math.ceil(x + w); xx++) {
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        // corner distance
        let cx = Math.max(x + rad, Math.min(xx + 0.5, x + w - rad));
        let cy = Math.max(y + rad, Math.min(yy + 0.5, y + h - rad));
        const dx = xx + 0.5 - cx, dy = yy + 0.5 - cy;
        if (dx * dx + dy * dy <= rad * rad) blend((yy * W + xx) * 3, c, alpha);
      }
    }
  };

  const wave = (yBase, amp, freq, phase, c, alpha) => {
    const tops = new Int32Array(W);
    for (let x = 0; x < W; x++) {
      tops[x] = Math.round(yBase + Math.sin(x * freq + phase) * amp + Math.sin(x * freq * 2.3 + phase * 1.7) * amp * 0.35);
    }
    for (let x = 0; x < W; x++) {
      for (let y = Math.max(0, tops[x]); y < H; y++) blend((y * W + x) * 3, c, alpha);
    }
  };

  const minDim = Math.min(W, H);
  const style = seed % 3;

  // 2) big soft glow + planets
  const glowC = hsl((hue + 180) % 360, 90, 62);
  circle(W * (0.2 + rng() * 0.6), H * (0.18 + rng() * 0.3), minDim * (0.34 + rng() * 0.1), glowC, 0.22, minDim * 0.2);
  const nDisc = 5 + Math.floor(rng() * 4);
  for (let k = 0; k < nDisc; k++) {
    const c = k % 2 === 0 ? hsl((hue + 120 + rng() * 120) % 360, 80, 62) : hsl((hue + rng() * 60) % 360, 85, 70);
    circle(rng() * W, rng() * H * 0.78, minDim * (0.05 + rng() * 0.2), c, 0.12 + rng() * 0.2);
  }

  // 3) style geometry
  if (style === 0) {
    for (let k = 0; k < 3; k++) {
      wave(H * (0.56 + 0.12 * k + rng() * 0.02), minDim * (0.03 + rng() * 0.04), (1.5 + rng() * 2.5) / W, rng() * 6.28,
        hsl((hue + 150 + k * 25) % 360, 55, 10 + k * 6), 0.86);
    }
  } else if (style === 1) {
    const cols = 3 + Math.floor(rng() * 3);
    for (let k = 0; k < cols; k++) {
      const bw = W * (0.05 + rng() * 0.12);
      const c = hsl((hue + 90 + k * 31) % 360, 82, 60);
      rect(W * (0.08 + k * 0.22), H * (0.1 + rng() * 0.25), W * (0.08 + k * 0.22) + bw, H * (0.7 + rng() * 0.2), c, 0.16);
    }
    const sunR = minDim * 0.16;
    circle(W * (0.62 + rng() * 0.18), H * (0.26 + rng() * 0.1), sunR, hsl((hue + 40) % 360, 95, 70), 0.92);
    circle(W * (0.62 + rng() * 0.18), H * (0.26 + rng() * 0.1), sunR * 1.5, hsl((hue + 40) % 360, 95, 70), 0.2, sunR);
  } else {
    const horizon = H * (0.58 + rng() * 0.08);
    rect(0, horizon, W, H, hsl((hue + 200) % 360, 45, 8), 0.82);
    const sunR = minDim * (0.1 + rng() * 0.06);
    const sx = W * (0.3 + rng() * 0.4);
    circle(sx, horizon - sunR * 0.55, sunR, hsl((hue + 30) % 360, 95, 66), 0.95);
    for (let k = 0; k < 6; k++) {
      const yy = horizon + 8 + k * (H * 0.055);
      const ww = sunR * (1.8 - k * 0.24);
      roundRect(sx - ww / 2, yy, ww, Math.max(3, H * 0.012), 4, hsl((hue + 30) % 360, 95, 66), 0.5 - k * 0.07);
    }
  }

  // 4) caption bars (stand-in for the prompt text, no font needed)
  const barH = Math.max(6, Math.round(minDim * 0.014));
  const barGap = Math.round(barH * 1.05);
  const barX = Math.round(W * 0.06);
  const maxW = W * 0.46;
  let by = Math.round(H * 0.86) - barH - barGap * 2;
  const nBars = 2 + Math.floor(rng() * 3);
  for (let k = 0; k < nBars; k++) {
    const bw = maxW * (0.35 + rng() * 0.6) * (k === nBars - 1 ? 0.6 : 1);
    roundRect(barX, by, bw, barH, barH / 2, [255, 255, 255], 0.86 - k * 0.14);
    by += barH + barGap;
  }
  // small "logo" mark
  const mark = Math.round(minDim * 0.05);
  roundRect(barX, Math.round(H * 0.07), mark, mark, mark * 0.28, [255, 255, 255], 0.92);
  roundRect(barX + mark * 1.35, Math.round(H * 0.07 + mark * 0.3), mark * 2.2, mark * 0.4, mark * 0.2, [255, 255, 255], 0.7);

  // 5) reference count badges (top-right) — i2i visual marker
  const refs = Math.max(0, Math.min(8, opts.refCount || 0));
  if (refs > 0) {
    const s = Math.round(minDim * 0.07);
    const gap = Math.round(s * 0.3);
    for (let k = 0; k < refs; k++) {
      const bx = W - Math.round(W * 0.05) - (refs - k) * (s + gap) + gap;
      const y = Math.round(H * 0.06);
      roundRect(bx, y, s, s, s * 0.22, hsl((hue + 60 + k * 47) % 360, 88, 64), 0.95);
      roundRect(bx + 2, y + 2, s - 4, s - 4, s * 0.18, [10, 10, 14], 0.25);
    }
  }

  // 6) translucent watermark-ish model variant tag bars at bottom-right
  const tagW = Math.round(W * 0.12), tagH = Math.max(4, Math.round(minDim * 0.008));
  roundRect(W - tagW - Math.round(W * 0.05), H - Math.round(H * 0.06), tagW, tagH, tagH / 2, [255, 255, 255], 0.45);

  return encodePng(W, H, data);
}

module.exports = { encodePng, renderMockImage, hashStr, mulberry32 };
