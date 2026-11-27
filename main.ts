// png-squeeze: squeeze a 1280x720 RGBA screenshot into the smallest lossless PNG.
// Node 22, standard library only. Reads /input/<id>/image.png, writes
// /output/<id>/image.png. Deterministic: no clock, no randomness.
//
// Pipeline per image:
//   1. Decode the stored PNG to RGBA.
//   2. Pick the smallest lossless form: palette (<=256 colours, count and
//      luminance orders), grey / grey+alpha, RGB / RGBA, with a tRNS key when
//      the image has a single fully-transparent value.
//   3. Pick per-row PNG filters (fixed 0/1/2/4, minimum-sum, fewest-pairs),
//      screened by zlib level 9.
//   4. Encode the winner's filtered data with an optimal-parsing DEFLATE
//      (hash-chain LZ77 + shortest-path parse + dynamic Huffman, iterated),
//      falling back to zlib level 9 whenever it is smaller.
//   5. Write a minimal PNG (IHDR, PLTE, tRNS, IDAT, IEND only), bit depth 8.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- tuning
const BLOCK_SIZE = 262144; // DEFLATE block size (bytes of filtered data)
const MAX_CHAIN = 64; // hash-chain candidates visited per position
const DP_ITERS = 1; // optimal-parse iterations per block
const ZLIB_OPTS = { level: 9, memLevel: 9 };

// ---------------------------------------------------------------- CRC / PNG
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(bytes, start = 0, end = bytes.length) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function adler32(data) {
  let a = 1, b = 0;
  let i = 0;
  const n = data.length;
  while (i < n) {
    const end = Math.min(i + 5552, n);
    while (i < end) { a += data[i++]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}
const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));
function pngOf(chunks) {
  let size = 8;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10), 0);
  let at = 8;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out.set(ascii(type), at + 4);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}
function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  new DataView(d.buffer).setUint32(0, width);
  new DataView(d.buffer).setUint32(4, height);
  d[8] = 8; d[9] = colourType;
  return d;
}

// ------------------------------------------------------- PNG decode (input)
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}
function decodePng(bytes) {
  if (bytes.length < 8 || bytes[0] !== 137 || bytes[1] !== 80 || bytes[2] !== 78 || bytes[3] !== 71) {
    throw new Error('not a PNG');
  }
  let at = 8;
  let width = 0, height = 0, colourType = 6;
  let plte = null, trns = null;
  const idat = [];
  while (at + 8 <= bytes.length) {
    const len = (bytes[at] << 24) | (bytes[at + 1] << 16) | (bytes[at + 2] << 8) | bytes[at + 3];
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      width = (data[0] << 24) | (data[1] << 16) | (data[2] << 8) | data[3];
      height = (data[4] << 24) | (data[5] << 16) | (data[6] << 8) | data[7];
      colourType = data[9];
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') plte = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    at += 12 + len;
  }
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const total = idat.reduce((a, c) => a + c.length, 0);
  const z = new Uint8Array(total);
  let p = 0;
  for (const c of idat) { z.set(c, p); p += c.length; }
  const raw = inflateSync(z);
  if (raw.length !== height * (stride + 1)) throw new Error('bad IDAT length');
  return unfilterToRgba(raw, width, height, colourType, plte, trns);
}

// Full unfilter into RGBA (handles every colour type and filter).
function unfilterToRgba(raw, width, height, colourType, plte, trns) {
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const rgba = new Uint8Array(width * height * 4);
  const prev = new Uint8Array(stride);
  const cur = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const src = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = y === 0 ? 0 : prev[i];
      const c = y === 0 || i < bpp ? 0 : prev[i - bpp];
      let v = src[i];
      if (f === 0) v = src[i];
      else if (f === 1) v = src[i] + a;
      else if (f === 2) v = src[i] + b;
      else if (f === 3) v = src[i] + ((a + b) >> 1);
      else if (f === 4) v = src[i] + paeth(a, b, c);
      else throw new Error('bad filter');
      cur[i] = v & 0xff;
    }
    prev.set(cur);
    const dst = rgba.subarray(y * width * 4, (y + 1) * width * 4);
    if (colourType === 6) dst.set(cur);
    else if (colourType === 2) {
      for (let x = 0, s = 0, o = 0; x < width; x++, s += 3, o += 4) {
        dst[o] = cur[s]; dst[o + 1] = cur[s + 1]; dst[o + 2] = cur[s + 2]; dst[o + 3] = 255;
      }
    } else if (colourType === 0) {
      for (let x = 0, o = 0; x < width; x++, o += 4) {
        const g = cur[x];
        dst[o] = g; dst[o + 1] = g; dst[o + 2] = g; dst[o + 3] = 255;
      }
    } else if (colourType === 4) {
      for (let x = 0, s = 0, o = 0; x < width; x++, s += 2, o += 4) {
        const g = cur[s];
        dst[o] = g; dst[o + 1] = g; dst[o + 2] = g; dst[o + 3] = cur[s + 1];
      }
    } else if (colourType === 3) {
      for (let x = 0, o = 0; x < width; x++, o += 4) {
        const idx = cur[x] * 3;
        dst[o] = plte[idx]; dst[o + 1] = plte[idx + 1]; dst[o + 2] = plte[idx + 2];
        dst[o + 3] = trns && cur[x] < trns.length ? trns[cur[x]] : 255;
      }
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------ image analysis
function analyse(rgba) {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = (rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.entries()].map(([word, count]) => ({
    rgba: [(word >>> 24) & 0xff, (word >>> 16) & 0xff, (word >>> 8) & 0xff, word & 0xff],
    word, count,
  }));
  return { opaque, grey, colours };
}

// The one fully-transparent value the image may key by tRNS instead of an
// alpha channel: every pixel opaque or that exact value at alpha 0, and no
// opaque pixel of the same value. Null when there is none.
function transparentKey(rgba, grey) {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) { out[s] = rgba[d]; out[s + 1] = rgba[d + 3]; }
    else { out[s] = rgba[d]; out[s + 1] = rgba[d + 1]; out[s + 2] = rgba[d + 2]; }
  }
  return out;
}

function paletteOrder(colours, order) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  return [...colours].sort((x, y) => {
    const ta = x.rgba[3] === 255 ? 1 : 0;
    const tb = y.rgba[3] === 255 ? 1 : 0;
    if (ta !== tb) return ta - tb;
    if (ta === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    return y.count - x.count || x.word - y.word;
  });
}

function paletteForm(rgba, colours, order) {
  const entries = paletteOrder(colours, order);
  const index = new Map(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.rgba[0]; plte[i * 3 + 1] = c.rgba[1]; plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    indices[i] = index.get((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]);
  }
  return { plte, trns, indices };
}

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance']) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum'],
      });
    }
    if (!grey) return forms;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct;
  let trns = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = { 0: 1, 2: 3, 4: 2, 6: 4 }[ct];
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: [0, 1, 2, 4, 'minsum', 'pairs'] });
  return forms;
}

// ------------------------------------------------------------------- filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) out.set(cur);
  else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}
function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}
function pairsOf(row, seen, stamp) {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) { seen[pair] = stamp; n++; }
  }
  return n;
}

// Filtered data of `samples` by `choice` (a fixed type, 'minsum' or 'pairs').
function filtered(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride));
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t]);
      const cost = choice === 'minsum' ? signedSum(trial[t]) : pairsOf(trial[t], seen, ++stamp);
      if (cost < best) { best = cost; type = t; }
    }
    raw[at] = type;
    raw.set(trial[type], at + 1);
  }
  return raw;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// Screen every form/filter choice by zlib level 9; return the winner.
function screen(rgba, width, height) {
  let best = null;
  for (const form of formsOf(rgba)) {
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, ZLIB_OPTS);
      const bytes = zlib.length + chunkBytes(form);
      if (best === null || bytes < best.bytes) {
        best = { form, choice, data, bytes, zlib };
      }
    }
  }
  return best;
}

function pngOfForm(width, height, form, idat) {
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}
// Optimal-parsing DEFLATE encoder (zopfli-style), pure JS, no dependencies.
// Input: Uint8Array of filtered PNG scanline data. Output: raw DEFLATE stream
// (dynamic- or fixed-Huffman blocks; caller wraps it in zlib). Deterministic:
// no clock, no randomness, no environment reads.
// Length symbols in DEFLATE are 257..285; LEN_SYM maps a length to 0..28,
// so a length symbol's code length is litLen[257 + LEN_SYM[len]].

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Uint8Array(259);
{
  for (let len = 3; len <= 258; len++) {
    let s = 0;
    while (s < 28 && len > LEN_BASE[s] + ((1 << LEN_EXTRA[s]) - 1)) s++;
    LEN_SYM[len] = s;
  }
  LEN_SYM[258] = 28;
}
const DIST_SYM = new Uint8Array(32769);
{
  for (let d = 1; d <= 32768; d++) {
    let s = 0;
    while (s < 29 && d > DIST_BASE[s] + ((1 << DIST_EXTRA[s]) - 1)) s++;
    DIST_SYM[d] = s;
  }
}
const LEN_MAX = new Uint16Array(29); // 258 does not fit in a byte
for (let s = 0; s < 29; s++) LEN_MAX[s] = LEN_BASE[s] + ((1 << LEN_EXTRA[s]) - 1);

// ---------- Huffman code lengths (length-limited to 15) ----------
function huffmanLengths(freqs, maxBits) {
  const n = freqs.length;
  const lengths = new Uint8Array(n);
  const syms = [];
  for (let i = 0; i < n; i++) if (freqs[i] > 0) syms.push(i);
  syms.sort((a, b) => (freqs[a] - freqs[b]) || (a - b));
  if (syms.length === 0) return lengths;
  if (syms.length === 1) { lengths[syms[0]] = 1; return lengths; }
  // Two-queue Huffman construction (deterministic).
  const nodeFreq = [];
  const nodeLeft = [];
  const nodeRight = [];
  for (const s of syms) { nodeFreq.push(freqs[s]); nodeLeft.push(-1); nodeRight.push(-1); }
  let q1 = 0;
  const q2 = [];
  let q2h = 0;
  const takeSmallest = () => {
    if (q1 >= syms.length) return q2[q2h++];
    if (q2h >= q2.length) return q1++;
    if (nodeFreq[q1] <= nodeFreq[q2[q2h]]) return q1++;
    return q2[q2h++];
  };
  let root = -1;
  for (let k = 0; k < syms.length - 1; k++) {
    const a = takeSmallest();
    const b = takeSmallest();
    const idx = nodeFreq.length;
    nodeFreq.push(nodeFreq[a] + nodeFreq[b]);
    nodeLeft.push(a); nodeRight.push(b);
    q2.push(idx);
    root = idx;
  }
  const depth = new Uint8Array(nodeFreq.length);
  const stack = [[root, 0]];
  while (stack.length) {
    const [nd, d] = stack.pop();
    depth[nd] = d;
    if (nodeLeft[nd] >= 0) { stack.push([nodeLeft[nd], d + 1]); stack.push([nodeRight[nd], d + 1]); }
  }
  for (let i = 0; i < syms.length; i++) lengths[syms[i]] = depth[i];
  // Length limiting (zlib-style overflow fix on bl_count): first clamp every
  // over-long code to maxBits so bl_count sums to the symbol count.
  let overflow = 0;
  const blCount = new Uint16Array(maxBits + 1);
  for (let i = 0; i < n; i++) {
    if (lengths[i] > maxBits) { overflow++; blCount[maxBits]++; }
    else if (lengths[i] > 0) blCount[lengths[i]]++;
  }
  if (overflow > 0) {
    do {
      let m = maxBits - 1;
      while (blCount[m] === 0) m--;
      blCount[m]--;
      blCount[m + 1] += 2;
      blCount[maxBits]--;
      overflow -= 2;
    } while (overflow > 0);
    const order = [...syms].sort((a, b) => (freqs[b] - freqs[a]) || (a - b));
    let p = 0;
    for (let bits = 1; bits <= maxBits; bits++) {
      for (let k = 0; k < blCount[bits]; k++) lengths[order[p++]] = bits;
    }
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const codes = new Uint16Array(n);
  const blCount = new Uint16Array(16);
  for (let i = 0; i < n; i++) if (lengths[i]) blCount[lengths[i]]++;
  const next = new Uint16Array(16);
  let code = 0;
  for (let b = 1; b <= 15; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len) { codes[i] = next[len]; next[len]++; }
  }
  return codes;
}

function revBits(code, len) {
  let r = 0;
  for (let i = 0; i < len; i++) { r = (r << 1) | ((code >> i) & 1); }
  return r;
}

// ---------- Bit writer (bits packed LSB-first; Huffman codes emitted MSB-first) ----------
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(value, len) {
    if (len === 0) return;
    this.acc |= (value & ((1 << len) - 1)) << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeCode(code, len) { this.write(revBits(code, len), len); }
  // Total bits written so far (including a partial final byte).
  get bits() { return this.bytes.length * 8 + this.nbits; }
  // The byte array as it stands (last byte partial if nbits > 0).
  snapshotBytes() {
    const out = this.bytes.slice();
    if (this.nbits > 0) out.push(this.acc & 0xff);
    return Uint8Array.from(out);
  }
  // Append another writer's exact bit sequence.
  appendBits(bytes, totalBits) {
    const full = Math.floor(totalBits / 8);
    for (let i = 0; i < full; i++) this.write(bytes[i], 8);
    const rem = totalBits % 8;
    if (rem) this.write(bytes[full], rem);
  }
  toUint8() {
    if (this.nbits > 0) { this.bytes.push(this.acc & 0xff); this.acc = 0; this.nbits = 0; }
    return Uint8Array.from(this.bytes);
  }
}

// ---------- LZ77 match finding (hash chains) ----------
const HASH_SIZE = 1 << 15;
const HASH_MASK = HASH_SIZE - 1;
function hash3(d, p) {
  return (((d[p] << 10) ^ (d[p + 1] << 5) ^ d[p + 2]) & HASH_MASK);
}

class Matcher {
  constructor(data, start, end) {
    this.d = data;
    this.start = start;
    this.end = end;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(Math.max(0, end - start));
    this.insertedUpTo = start;
  }
  // Insert positions [insertedUpTo, to) — only positions with 3 bytes left.
  insertUpTo(to) {
    const d = this.d;
    const end = Math.min(to, this.end - 2);
    for (let p = this.insertedUpTo; p < end; p++) {
      const h = hash3(d, p);
      this.prev[p - this.start] = this.head[h];
      this.head[h] = p;
    }
    if (end > this.insertedUpTo) this.insertedUpTo = end;
  }
  // Best match at pos. With a cost model (litLen/distLen given) picks the
  // cheapest match; otherwise the longest. Returns {len, dist}.
  // litPref (when given) is the prefix sum of literal costs over the block,
  // indexed by offset from the block start `base`, so a match's literal cost
  // is O(1). The matcher itself is global (warm across blocks); `base` is
  // the block's start, used only to index litPref.
  findBest(pos, maxChain, niceLen, litLen, distLen, litPref, base, blockEnd) {
    const d = this.d, end = this.end;
    if (pos + 3 > end) return { len: 0, dist: 0 };
    const h = hash3(d, pos);
    let cand = this.head[h];
    let bestLen = 0, bestDist = 0;
    let bestScore = Infinity; // cost-model: (match bits - literal bits); else: -len
    // Matches never run past the block's end: each block is its own Huffman
    // block, and a match crossing it would decode bytes of the next block.
    const maxLen = Math.min(258, blockEnd - pos);
    const minPos = Math.max(this.start, pos - 32768);
    const off = pos - base;
    let chain = 0;
    while (cand >= minPos && chain < maxChain) {
      chain++;
      if (d[cand] === d[pos] && d[cand + 1] === d[pos + 1]) {
        let len = 2;
        while (len < maxLen && d[cand + len] === d[pos + len]) len++;
        if (len >= 3) {
          if (!litLen) {
            if (len > bestLen) { bestLen = len; bestDist = pos - cand; }
          } else {
            const ls = LEN_SYM[len];
            const ds = DIST_SYM[pos - cand];
            const litCost = litPref[off + len] - litPref[off];
            const score = (litLen[257 + ls] + LEN_EXTRA[ls] + distLen[ds] + DIST_EXTRA[ds]) - litCost;
            if (score < bestScore) { bestScore = score; bestLen = len; bestDist = pos - cand; }
          }
        }
      }
      if (bestLen >= niceLen || bestLen >= maxLen) break;
      cand = this.prev[cand - this.start];
    }
    return { len: bestLen, dist: bestDist };
  }
}

// ---------- Optimal parse (shortest path DP) ----------
// Symbols absent from the tables cost a fallback instead of 0: a zero cost
// would let the DP shred long matches into short ones that use free symbols.
// The fallback comes from smoothed frequencies (every symbol +1) so that
// e.g. a far distance is not priced as cheaply as distance 1.
function smoothedLengths(freqs, maxBits) {
  const s = new Uint32Array(freqs.length);
  for (let i = 0; i < freqs.length; i++) s[i] = freqs[i] + 1;
  return huffmanLengths(s, maxBits);
}
function effectiveCosts(lengths, fallback) {
  const out = new Uint8Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) out[i] = lengths[i] || fallback;
  return out;
}
function maxLenOf(lengths) {
  let m = 0;
  for (let i = 0; i < lengths.length; i++) if (lengths[i] > m) m = lengths[i];
  return m || 8;
}

function optimalParse(d, start, end, litLen, distLen, maxChain, matcher) {
  const n = end - start;
  const litC = effectiveCosts(litLen, maxLenOf(litLen));
  const distC = effectiveCosts(distLen, maxLenOf(distLen));
  const litPref = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) litPref[i + 1] = litPref[i] + litC[d[start + i]];
  const cost = new Float64Array(n + 1);
  cost.fill(Infinity);
  cost[0] = 0;
  const prevPos = new Int32Array(n + 1);
  const prevLen = new Int32Array(n + 1);
  const prevDist = new Int32Array(n + 1);
  const mLen = new Int32Array(n);
  const mDist = new Int32Array(n);
  const mDone = new Uint8Array(n);
  const niceLen = 128;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    const pos = start + i;
    const lc = ci + litC[d[pos]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc; prevPos[i + 1] = i; prevLen[i + 1] = 0;
    }
    if (i + 3 <= n) {
      if (!mDone[i]) {
        matcher.insertUpTo(pos);
        const m = matcher.findBest(pos, maxChain, niceLen, litC, distC, litPref, start, end);
        mLen[i] = m.len; mDist[i] = m.dist; mDone[i] = 1;
      }
      const ml = mLen[i];
      if (ml >= 3) {
        const md = mDist[i];
        const ds = DIST_SYM[md];
        const dc = distC[ds] + DIST_EXTRA[ds];
        const topSym = LEN_SYM[ml];
        for (let ls = topSym; ls >= 0; ls--) {
          const L = Math.min(ml, LEN_MAX[ls]);
          if (L < 3) break;
          const c = ci + litC[257 + ls] + LEN_EXTRA[ls] + dc;
          const j = i + L;
          if (c < cost[j]) {
            cost[j] = c; prevPos[j] = i; prevLen[j] = L; prevDist[j] = md;
          }
        }
      }
    }
    matcher.insertUpTo(pos + 1);
  }
  const ops = [];
  let j = n;
  while (j > 0) {
    const i = prevPos[j];
    const L = prevLen[j];
    if (L === 0) ops.push({ len: 0, dist: 0, pos: start + i });
    else ops.push({ len: L, dist: prevDist[j], pos: start + i });
    j = i;
  }
  ops.reverse();
  return ops;
}

// Greedy lazy parse (initial frequency estimates).
function lazyParse(d, start, end, maxChain, matcher) {
  const n = end - start;
  const ops = [];
  let i = 0;
  while (i < n) {
    const pos = start + i;
    matcher.insertUpTo(pos);
    if (i + 3 > n) { ops.push({ len: 0, dist: 0, pos }); i++; continue; }
    const m = matcher.findBest(pos, maxChain, 128, null, null, null, start, end);
    if (m.len < 3) { ops.push({ len: 0, dist: 0, pos }); i++; continue; }
    if (i + 1 + 3 <= n) {
      matcher.insertUpTo(pos + 1);
      const m2 = matcher.findBest(pos + 1, maxChain, 128, null, null, null, start, end);
      if (m2.len > m.len + 1) { ops.push({ len: 0, dist: 0, pos }); i++; continue; }
    }
    ops.push({ len: m.len, dist: m.dist, pos });
    i += m.len;
  }
  return ops;
}

function opsFrequencies(d, ops) {
  const litFreq = new Uint32Array(288);
  const distFreq = new Uint32Array(32);
  for (const op of ops) {
    if (op.len === 0) litFreq[d[op.pos]]++;
    else {
      litFreq[257 + LEN_SYM[op.len]]++;
      distFreq[DIST_SYM[op.dist]]++;
    }
  }
  litFreq[256]++;
  return { litFreq, distFreq };
}

const FIXED_LIT_LEN = new Uint8Array(288);
const FIXED_DIST_LEN = new Uint8Array(32);
{
  for (let i = 0; i < 144; i++) FIXED_LIT_LEN[i] = 8;
  for (let i = 144; i < 256; i++) FIXED_LIT_LEN[i] = 9;
  for (let i = 256; i < 280; i++) FIXED_LIT_LEN[i] = 7;
  for (let i = 280; i < 288; i++) FIXED_LIT_LEN[i] = 8;
  FIXED_DIST_LEN.fill(5);
}

function emitDynamicBlock(w, d, ops, isLast, litLen, distLen) {
  const litCode = canonicalCodes(litLen);
  const distCode = canonicalCodes(distLen);
  let litCount = 288;
  while (litCount > 257 && litLen[litCount - 1] === 0) litCount--;
  let distCount = 32;
  while (distCount > 1 && distLen[distCount - 1] === 0) distCount--;
  w.write(isLast ? 1 : 0, 1);
  w.write(2, 2);
  w.write(litCount - 257, 5);
  w.write(distCount - 1, 5);
  const all = new Uint8Array(litCount + distCount);
  all.set(litLen.subarray(0, litCount), 0);
  all.set(distLen.subarray(0, distCount), litCount);
  const seq = [];
  let i = 0;
  while (i < all.length) {
    const v = all[i];
    let run = 1;
    while (i + run < all.length && all[i + run] === v) run++;
    if (v === 0) {
      let r = run;
      while (r >= 11) { const take = Math.min(r, 138); seq.push([18, 7, take - 11]); r -= take; }
      if (r >= 3) { seq.push([17, 3, r - 3]); r = 0; }
      while (r > 0) { seq.push([0, 0, 0]); r--; }
    } else {
      seq.push([v, 0, 0]);
      let r = run - 1;
      while (r >= 3) { const take = Math.min(r, 6); seq.push([16, 2, take - 3]); r -= take; }
      while (r > 0) { seq.push([v, 0, 0]); r--; }
    }
    i += run;
  }
  const clFreq = new Uint32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  let hclen = 19;
  while (hclen > 4 && clLen[ORDER[hclen - 1]] === 0) hclen--;
  w.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.write(clLen[ORDER[k]], 3);
  const clCode = canonicalCodes(clLen);
  for (const [s, eb, ev] of seq) {
    w.writeCode(clCode[s], clLen[s]);
    if (eb) w.write(ev, eb);
  }
  emitBody(w, d, ops, litCode, litLen, distCode, distLen);
  w.writeCode(litCode[256], litLen[256]);
}

function emitBody(w, d, ops, litCode, litLen, distCode, distLen) {
  for (const op of ops) {
    if (op.len === 0) {
      const sym = d[op.pos];
      w.writeCode(litCode[sym], litLen[sym]);
    } else {
      const ls = LEN_SYM[op.len];
      w.writeCode(litCode[257 + ls], litLen[257 + ls]);
      if (LEN_EXTRA[ls]) w.write(op.len - LEN_BASE[ls], LEN_EXTRA[ls]);
      const ds = DIST_SYM[op.dist];
      w.writeCode(distCode[ds], distLen[ds]);
      if (DIST_EXTRA[ds]) w.write(op.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
}

function emitFixedBlock(w, d, ops, isLast) {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distCode = canonicalCodes(FIXED_DIST_LEN);
  w.write(isLast ? 1 : 0, 1);
  w.write(1, 2);
  emitBody(w, d, ops, litCode, FIXED_LIT_LEN, distCode, FIXED_DIST_LEN);
  w.writeCode(litCode[256], FIXED_LIT_LEN[256]);
}

// Encode one block [start, end) into the shared bit writer `w`.
// The block is emitted twice (dynamic and fixed Huffman) and the smaller
// bit sequence is appended, so block boundaries stay bit-continuous.
function encodeBlock(w, d, start, end, isLast, lazyMatcher, dpMatcher, maxChain = 32, iters = 1) {
  const ops0 = lazyParse(d, start, end, maxChain, lazyMatcher);
  let { litFreq, distFreq } = opsFrequencies(d, ops0);
  // The DP's cost model uses smoothed lengths (every symbol +1) so unused
  // symbols are priced honestly; emission uses the true frequencies.
  let litLen = smoothedLengths(litFreq, 15);
  let distLen = smoothedLengths(distFreq, 15);
  let ops = ops0;
  for (let it = 0; it < iters; it++) {
    // A second DP pass over the same block must not reuse the persistent
    // matcher: its chains hold positions ahead of the scan (left by pass 1).
    const m = it === 0 ? dpMatcher : new Matcher(d, start, end);
    ops = optimalParse(d, start, end, litLen, distLen, maxChain, m);
    ({ litFreq, distFreq } = opsFrequencies(d, ops));
    litLen = smoothedLengths(litFreq, 15);
    distLen = smoothedLengths(distFreq, 15);
  }
  const ef = opsFrequencies(d, ops);
  const emitLit = huffmanLengths(ef.litFreq, 15);
  const emitDist = huffmanLengths(ef.distFreq, 15);
  if (emitDist.every((x) => x === 0)) emitDist[0] = 1;
  const wd = new BitWriter();
  emitDynamicBlock(wd, d, ops, isLast, emitLit, emitDist);
  // Emit a fixed-Huffman block only when its analytic bit cost can beat the
  // dynamic block's actual bits (saves a whole second emission otherwise).
  let fixedBits = 3 + FIXED_LIT_LEN[256];
  for (const op of ops) {
    if (op.len === 0) fixedBits += FIXED_LIT_LEN[d[op.pos]];
    else {
      const ls = LEN_SYM[op.len];
      fixedBits += FIXED_LIT_LEN[257 + ls] + LEN_EXTRA[ls];
      const ds = DIST_SYM[op.dist];
      fixedBits += FIXED_DIST_LEN[ds] + DIST_EXTRA[ds];
    }
  }
  if (fixedBits >= wd.bits) { w.appendBits(wd.snapshotBytes(), wd.bits); return; }
  const wf = new BitWriter();
  emitFixedBlock(wf, d, ops, isLast);
  if (wd.bits <= wf.bits) w.appendBits(wd.snapshotBytes(), wd.bits);
  else w.appendBits(wf.snapshotBytes(), wf.bits);
}

// Whole-data encoder: split into blocks of blockSize, one continuous stream.
// Returns raw DEFLATE stream.
function deflateOptimal(data, blockSize = 262144, maxChain = 32, iters = 1) {
  const w = new BitWriter();
  // Two matchers for the whole image, one per pass: hash chains stay warm
  // across block boundaries (only the Huffman tables reset), like zlib's
  // window. They must be separate: the lazy pass walks the whole block and
  // would otherwise leave future positions in the DP's chains.
  const lazyMatcher = new Matcher(data, 0, data.length);
  const dpMatcher = new Matcher(data, 0, data.length);
  if (data.length === 0) {
    w.write(1, 1); w.write(1, 2); // final fixed empty block
    const code = canonicalCodes(FIXED_LIT_LEN);
    w.writeCode(code[256], FIXED_LIT_LEN[256]);
    return w.toUint8();
  }
  let off = 0;
  while (off < data.length) {
    const end = Math.min(data.length, off + blockSize);
    encodeBlock(w, data, off, end, end === data.length, lazyMatcher, dpMatcher, maxChain, iters);
    off = end;
  }
  return w.toUint8();
}


function zlibWrap(rawDeflate, data) {
  const ad = adler32(data);
  const out = new Uint8Array(rawDeflate.length + 6);
  out[0] = 0x78; out[1] = 0xda;
  out.set(rawDeflate, 2);
  out[out.length - 4] = (ad >>> 24) & 0xff;
  out[out.length - 3] = (ad >>> 16) & 0xff;
  out[out.length - 2] = (ad >>> 8) & 0xff;
  out[out.length - 1] = ad & 0xff;
  return out;
}
// --------------------------------------------------------------------- driver
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const best = screen(image.rgba, image.width, image.height);
  // Optimal-parsing DEFLATE of the winner; keep whichever stream is smaller.
  // Palette data is one byte a pixel with long runs: zlib level 9 already
  // parses it near-optimally and the block split costs more than the DP
  // gains, so it keeps its zlib stream.
  let idat = best.zlib;
  if (best.form.colourType !== 3) {
    const custom = zlibWrap(deflateOptimal(best.data, BLOCK_SIZE, MAX_CHAIN, DP_ITERS), best.data);
    if (custom.length < best.zlib.length) idat = custom;
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), pngOfForm(image.width, image.height, best.form, idat));
}
