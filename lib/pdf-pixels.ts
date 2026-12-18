import { deflateSync } from 'zlib';
import { decode as decodeJpeg } from 'jpeg-js';
import {
  PDFArray, PDFBool, PDFContext, PDFDict, PDFHexString, PDFName, PDFNumber, PDFRawStream, PDFRef, PDFStream, PDFString, decodePDFRawStream,
} from 'pdf-lib';

// Reads the pixels of an image inside a PDF (a scanned page, usually) as
// grayscale, so we can see what's underneath a box drawn on top of it.
// Everything stays in memory. Supported: JPEG (DCTDecode), Flate/LZW/
// uncompressed with PNG predictors, gray/RGB/CMYK/ICC/indexed colour, 1–16
// bits. Fax (CCITT), JBIG2 and JPEG 2000 scans aren't decoded: callers
// report those as "couldn't check" rather than clean.

export type Gray = { w: number; h: number; px: Uint8Array };
export type GrayResult = Gray | { unsupported: string };

const MAX_PIXELS = 40_000_000;

const lookup = (ctx: PDFContext, v: unknown): unknown => (v instanceof PDFRef ? ctx.lookup(v) : v);
const num = (v: unknown): number | null => (v instanceof PDFNumber ? v.asNumber() : null);
const nameOf = (v: unknown): string | null => (v instanceof PDFName ? v.decodeText() : null);

// The colour space as: components per pixel, plus a palette for Indexed.
type Space = { comps: number; kind: 'gray' | 'rgb' | 'cmyk' | 'sep'; palette?: Uint8Array; baseComps?: number; baseKind?: 'gray' | 'rgb' | 'cmyk' };

function space(ctx: PDFContext, raw: unknown, depth = 0): Space | null {
  const v = lookup(ctx, raw);
  const n = nameOf(v);
  if (n) {
    if (n === 'DeviceGray' || n === 'CalGray' || n === 'G') return { comps: 1, kind: 'gray' };
    if (n === 'DeviceRGB' || n === 'CalRGB' || n === 'RGB') return { comps: 3, kind: 'rgb' };
    if (n === 'DeviceCMYK' || n === 'CMYK') return { comps: 4, kind: 'cmyk' };
    return null;
  }
  if (!(v instanceof PDFArray) || depth > 3) return null;
  const items = v.asArray();
  const fam = nameOf(lookup(ctx, items[0]));
  if (fam === 'CalGray') return { comps: 1, kind: 'gray' };
  if (fam === 'CalRGB' || fam === 'Lab') return { comps: 3, kind: 'rgb' };
  if (fam === 'ICCBased') {
    const s = lookup(ctx, items[1]);
    const N = s instanceof PDFStream ? num(s.dict.get(PDFName.of('N'))) : null;
    if (N === 1) return { comps: 1, kind: 'gray' };
    if (N === 3) return { comps: 3, kind: 'rgb' };
    if (N === 4) return { comps: 4, kind: 'cmyk' };
    return null;
  }
  if (fam === 'Separation') return { comps: 1, kind: 'sep' }; // tint 1 = full ink
  if (fam === 'Indexed' || fam === 'I') {
    const base = space(ctx, items[1], depth + 1);
    const hival = num(lookup(ctx, items[2]));
    if (!base || base.kind === 'sep' || hival == null) return null;
    const lk = lookup(ctx, items[3]);
    let palette: Uint8Array | null = null;
    if (lk instanceof PDFString || lk instanceof PDFHexString) palette = lk.asBytes();
    else if (lk instanceof PDFRawStream) { try { palette = decodePDFRawStream(lk).decode(); } catch { palette = null; } }
    if (!palette) return null;
    return { comps: 1, kind: 'gray', palette, baseComps: base.comps, baseKind: base.kind as 'gray' | 'rgb' | 'cmyk' };
  }
  return null;
}

const grayOf = (kind: 'gray' | 'rgb' | 'cmyk', a: number, b: number, c: number, d: number): number => {
  if (kind === 'gray') return a;
  if (kind === 'rgb') return (a * 77 + b * 150 + c * 29) >> 8;
  // CMYK: ink adds darkness.
  return Math.max(0, 255 - Math.min(255, ((a * 77 + b * 150 + c * 29) >> 8) + d));
};

// Undo PNG row filters (Predictor 10–15).
function unpredict(data: Uint8Array, colors: number, bpc: number, columns: number): Uint8Array {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  const rows = Math.floor(data.length / (rowLen + 1));
  const out = new Uint8Array(rows * rowLen);
  let prev = new Uint8Array(rowLen);
  for (let r = 0; r < rows; r++) {
    const type = data[r * (rowLen + 1)];
    const src = data.subarray(r * (rowLen + 1) + 1, (r + 1) * (rowLen + 1));
    const cur = out.subarray(r * rowLen, (r + 1) * rowLen);
    for (let i = 0; i < rowLen; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      let x = src[i];
      if (type === 1) x += a;
      else if (type === 2) x += b;
      else if (type === 3) x += (a + b) >> 1;
      else if (type === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        x += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      cur[i] = x & 255;
    }
    prev = cur;
  }
  return out;
}

export function imageGray(ctx: PDFContext, stream: PDFRawStream): GrayResult {
  const d = stream.dict;
  const w = num(lookup(ctx, d.get(PDFName.of('Width')))) || 0;
  const h = num(lookup(ctx, d.get(PDFName.of('Height')))) || 0;
  if (w < 1 || h < 1) return { unsupported: 'no size' };
  if (w * h > MAX_PIXELS) return { unsupported: 'too large' };
  const im = lookup(ctx, d.get(PDFName.of('ImageMask')));
  if (im instanceof PDFBool && im.asBoolean()) return { unsupported: 'stencil mask' };
  const fv = lookup(ctx, d.get(PDFName.of('Filter')));
  const filters = fv instanceof PDFArray ? fv.asArray().map((x) => nameOf(lookup(ctx, x)) || '') : fv ? [nameOf(fv) || ''] : [];
  const last = filters[filters.length - 1] || '';
  let out: Uint8Array;

  if (last === 'DCTDecode' || last === 'DCT') {
    if (filters.length > 1) return { unsupported: 'JPEG inside another filter' };
    let jpg: { width: number; height: number; data: Uint8Array };
    try {
      jpg = decodeJpeg(stream.contents, { useTArray: true, formatAsRGBA: false, tolerantDecoding: true, maxResolutionInMP: 50, maxMemoryUsageInMB: 600 });
    } catch {
      return { unsupported: 'JPEG' };
    }
    if (jpg.width !== w || jpg.height !== h) { /* trust the JPEG's own size */ }
    const n = jpg.width * jpg.height;
    out = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 3) out[i] = (jpg.data[j] * 77 + jpg.data[j + 1] * 150 + jpg.data[j + 2] * 29) >> 8;
    return finish({ w: jpg.width, h: jpg.height, px: out });
  }
  if (last === 'CCITTFaxDecode' || last === 'CCF') return { unsupported: 'fax (CCITT)' };
  if (last === 'JBIG2Decode') return { unsupported: 'JBIG2' };
  if (last === 'JPXDecode') return { unsupported: 'JPEG 2000' };

  const cs = space(ctx, d.get(PDFName.of('ColorSpace')) ?? d.get(PDFName.of('CS')));
  if (!cs) return { unsupported: 'colour space' };
  const bpc = num(lookup(ctx, d.get(PDFName.of('BitsPerComponent')))) || 8;
  if (![1, 2, 4, 8, 16].includes(bpc)) return { unsupported: 'bit depth' };
  let bytes: Uint8Array;
  try {
    bytes = filters.length ? decodePDFRawStream(stream).decode() : stream.contents;
  } catch {
    return { unsupported: filters.join('+') || 'stream' };
  }
  const dpRaw = lookup(ctx, d.get(PDFName.of('DecodeParms')) ?? d.get(PDFName.of('DP')));
  const dp = dpRaw instanceof PDFArray ? lookup(ctx, dpRaw.asArray()[dpRaw.size() - 1]) : dpRaw;
  if (dp instanceof PDFDict) {
    const pred = num(lookup(ctx, dp.get(PDFName.of('Predictor')))) || 1;
    if (pred === 2) return { unsupported: 'TIFF predictor' };
    if (pred >= 10) {
      bytes = unpredict(bytes,
        num(lookup(ctx, dp.get(PDFName.of('Colors')))) || 1,
        num(lookup(ctx, dp.get(PDFName.of('BitsPerComponent')))) || bpc,
        num(lookup(ctx, dp.get(PDFName.of('Columns')))) || 1);
    }
  }
  const rowBytes = Math.ceil((w * cs.comps * bpc) / 8);
  if (bytes.length < rowBytes * h) return { unsupported: 'short data' };
  const decodeArr = lookup(ctx, d.get(PDFName.of('Decode')) ?? d.get(PDFName.of('D')));
  const invert = decodeArr instanceof PDFArray && decodeArr.size() >= 2 && num(lookup(ctx, decodeArr.get(0))) === 1 && num(lookup(ctx, decodeArr.get(1))) === 0;
  const maxV = (1 << Math.min(bpc, 8)) - 1;
  const sample = (row: number, idx: number): number => {
    const base = row * rowBytes;
    if (bpc === 8) return bytes[base + idx];
    if (bpc === 16) return bytes[base + idx * 2];
    const bit = idx * bpc;
    const v = (bytes[base + (bit >> 3)] >> (8 - bpc - (bit & 7))) & maxV;
    return cs.palette ? v : Math.round((v * 255) / maxV);
  };
  out = new Uint8Array(w * h);
  const pal = cs.palette, pc = cs.baseComps || 1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let g: number;
      if (pal) {
        const i = sample(y, x) * pc;
        g = grayOf(cs.baseKind || 'gray', pal[i] ?? 255, pal[i + 1] ?? 0, pal[i + 2] ?? 0, pal[i + 3] ?? 0);
      } else if (cs.comps === 1) {
        g = sample(y, x);
        if (invert) g = 255 - g;
        if (cs.kind === 'sep') g = 255 - g;
      } else {
        const k = x * cs.comps;
        g = grayOf(cs.kind as 'rgb' | 'cmyk', sample(y, k), sample(y, k + 1), sample(y, k + 2), cs.comps === 4 ? sample(y, k + 3) : 0);
      }
      out[y * w + x] = g;
    }
  }
  return finish({ w, h, px: out });
}

// A scan is mostly paper. A picture that's mostly dark is a negative (or an
// inverted CMYK JPEG): flip it so "ink" always means dark.
function finish(g: Gray): Gray {
  let sum = 0, n = 0;
  const step = Math.max(1, Math.floor(g.px.length / 20000));
  for (let i = 0; i < g.px.length; i += step) { sum += g.px[i]; n++; }
  if (n && sum / n < 70) for (let i = 0; i < g.px.length; i++) g.px[i] = 255 - g.px[i];
  return g;
}

// How much writing is inside a pixel box. Table rules and form lines
// (rows or columns that are dark almost end to end) don't count: covering
// a line isn't hiding a value, covering letters and digits is.
export type Ink = { ratio: number; dark: number; pixels: number };

export function inkIn(g: Gray, box: [number, number, number, number]): Ink | null {
  const x0 = Math.max(0, Math.floor(box[0])), y0 = Math.max(0, Math.floor(box[1]));
  const x1 = Math.min(g.w, Math.ceil(box[2])), y1 = Math.min(g.h, Math.ceil(box[3]));
  const bw = x1 - x0, bh = y1 - y0;
  if (bw < 4 || bh < 4) return null;
  // Paper brightness from the area around the box.
  const mx = Math.max(8, Math.round(bw * 0.5)), my = Math.max(8, Math.round(bh * 0.5));
  const cx0 = Math.max(0, x0 - mx), cy0 = Math.max(0, y0 - my), cx1 = Math.min(g.w, x1 + mx), cy1 = Math.min(g.h, y1 + my);
  const hist = new Uint32Array(256);
  let total = 0;
  for (let y = cy0; y < cy1; y++) for (let x = cx0; x < cx1; x++) { hist[g.px[y * g.w + x]]++; total++; }
  let acc = 0, paper = 255;
  for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= total * 0.9) { paper = v; break; } }
  paper = Math.max(paper, 96);
  const thr = Math.min(paper * 0.62, paper - 40);
  const dark = new Uint8Array(bw * bh);
  const rowDark = new Uint32Array(bh), colDark = new Uint32Array(bw);
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      if (g.px[(y0 + y) * g.w + x0 + x] < thr) { dark[y * bw + x] = 1; rowDark[y]++; colDark[x]++; }
    }
  }
  let count = 0;
  for (let y = 0; y < bh; y++) {
    if (rowDark[y] > bw * 0.75) continue;
    for (let x = 0; x < bw; x++) if (dark[y * bw + x] && colDark[x] <= bh * 0.75) count++;
  }
  return { ratio: count / (bw * bh), dark: count, pixels: bw * bh };
}

// ---------- PNG (grayscale) for showing what's underneath ----------

let crcTable: Uint32Array | null = null;
function crc32(buf: Uint8Array): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

// The pixels in `box` (plus a margin, for context) as a PNG data URL.
export function grayCropPng(g: Gray, box: [number, number, number, number], maxW = 520): string | null {
  const bw = box[2] - box[0], bh = box[3] - box[1];
  const mx = Math.max(14, bw * 0.35), my = Math.max(10, bh * 0.8);
  const x0 = Math.max(0, Math.floor(box[0] - mx)), y0 = Math.max(0, Math.floor(box[1] - my));
  const x1 = Math.min(g.w, Math.ceil(box[2] + mx)), y1 = Math.min(g.h, Math.ceil(box[3] + my));
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  const f = Math.max(1, Math.ceil((x1 - x0) / maxW));
  const w = Math.floor((x1 - x0) / f), h = Math.floor((y1 - y0) / f);
  if (w < 2 || h < 2 || w * h > 2_000_000) return null;
  const raw = new Uint8Array((w + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w + 1)] = 0; // filter: none
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let dy = 0; dy < f; dy++) for (let dx = 0; dx < f; dx++) s += g.px[(y0 + y * f + dy) * g.w + x0 + x * f + dx];
      raw[y * (w + 1) + 1 + x] = Math.round(s / (f * f));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', new Uint8Array(0)),
  ]);
  return `data:image/png;base64,${png.toString('base64')}`;
}
