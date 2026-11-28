// png-squeeze-01: squeeze 1280x720 RGBA screenshots into the smallest lossless PNG.
// One run answers all 8 instances in /input/<id>/image.png, writing /output/<id>/image.png.
// Strategy: analyse each image (opaque? grey? <=256 colours? single transparent value?),
// try the forms the contest's own scale compressor screens (palette by count / by luminance,
// grey / grey+alpha / RGB / RGBA, with a tRNS key where one transparent value fits), screen
// each form's filter choices (fixed 0-4, minimum-sum, fewest-pairs, brute-force per row) by
// zlib level 6, then write the winner with the best of several level-9 deflates.
// Pure Node built-ins, deterministic (no clock, no randomness), single file.
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants, deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- PNG codec
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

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

const ascii = (s) => Uint8Array.from(s, (ch) => ch.charCodeAt(0));

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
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
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Decode any PNG the contest's checker reads into RGBA (or throw with a reason). */
function decodePng(bytes) {
  if (bytes.length < 8 || SIGNATURE.some((b, i) => bytes[i] !== b)) throw new Error('no PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' CRC fails');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      if (header !== null) throw new Error('IHDR twice');
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9] };
      if (header.depth !== 8 || !Object.hasOwn(CHANNELS, header.colourType)) throw new Error('unsupported IHDR');
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error('chunk ' + type + ' not read');
  }
  if (!ended || idat.length === 0) throw new Error('no IEND or no IDAT');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('IDAT inflates to ' + raw.length + ', not ' + expected);
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('row ' + y + ' filter ' + ft);
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- analysis
function wordsOf(rgba) {
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  return new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
}

/** Whether every pixel is opaque, whether every pixel is grey, and its colours when at most 256. */
function analyse(rgba) {
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(c, 1);
      } else counts.set(c, k + 1);
    }
  }
  const colours = many ? null : [...counts.keys()].map((c) => {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    return { rgba: [b[0], b[1], b[2], b[3]], word: c, count: counts.get(c) };
  });
  return { opaque, grey, colours };
}

/**
 * The one fully transparent value (grey or RGB) the image may key by tRNS instead of an
 * alpha channel: every pixel opaque or that exact value at alpha 0, and no opaque pixel
 * of the same value. Null when there is none.
 */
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

/** The image's samples in colour type ct (0, 2, 4 or 6) from its RGBA. */
function samplesOf(rgba, ct) {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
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
    plte[i * 3] = c.rgba[0];
    plte[i * 3 + 1] = c.rgba[1];
    plte[i * 3 + 2] = c.rgba[2];
    if (c.rgba[3] !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.rgba[3]);
  const n = rgba.length >>> 2;
  const u32 = wordsOf(rgba);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]);
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- filters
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
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

const BRUTE_CONTEXT = 32768;
const BRUTE_LEVEL = 4;

/**
 * Filtered data of samples (height rows of width x bpp), each row behind its filter byte,
 * by choice: a fixed type 0-4 for every row, or 'minsum' / 'pairs' / 'brute' per row.
 */
function filtered(samples, width, height, bpp, choice, raw = new Uint8Array(height * (width * bpp + 1))) {
  const stride = width * bpp;
  const trial = Array.from({ length: 5 }, () => new Uint8Array(stride + 1));
  for (let t = 0; t < 5; t++) trial[t][0] = t;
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
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost;
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else cost = deflateSync(trial[t], before.length === 0 ? { level: BRUTE_LEVEL, memLevel: 9 } : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before }).length;
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screen
const SCREEN = Object.freeze({ level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY });
const FILTERS = Object.freeze({
  palette: Object.freeze([0]),
  paletteByLuminance: Object.freeze([0, 'minsum', 'brute']),
  channels: Object.freeze([0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute']),
});

function formsOf(rgba) {
  const { opaque, grey, colours } = analyse(rgba);
  const forms = [];
  if (colours !== null) {
    for (const [order, filters] of [
      ['count', FILTERS.palette],
      ['luminance', FILTERS.paletteByLuminance],
    ]) {
      const p = paletteForm(rgba, colours, order);
      forms.push({ colourType: 3, bpp: 1, samples: p.indices, plte: p.plte, trns: p.trns, filters });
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
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: FILTERS.channels });
  return forms;
}

const chunkBytes = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

/** Screen every form/filter choice at zlib level 6; return the smallest (form, choice, raw data). */
function screen(rgba, width, height) {
  let best = null;
  let spare = null;
  for (const form of formsOf(rgba)) {
    const size = height * (width * form.bpp + 1);
    const chunks = chunkBytes(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice, spare !== null && spare.length === size ? spare : new Uint8Array(size));
      spare = null;
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + chunks;
      if (best === null || bytes < best.bytes) {
        if (best !== null) spare = best.data;
        best = { form, choice, data, bytes };
      } else spare = data;
    }
  }
  return best;
}

/** The PNG of the screened winner: its raw data deflated by the optimal parser, with
 * zlib level 9 as a fallback whenever it writes fewer bytes. */
function squeezePng(rgba, width, height) {
  const { form, data } = screen(rgba, width, height);
  const tries = [
    deflateOptimal(data),
    deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY }),
    deflateSync(data, { level: 9, memLevel: 9, strategy: constants.Z_FILTERED }),
    deflateSync(data, { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY }),
    deflateSync(data, SCREEN),
  ];
  let idat = tries[0];
  for (const t of tries) if (t.length < idat.length) idat = t;
  const chunks = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', new Uint8Array(idat)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- optimal DEFLATE
// Optimal-parse DEFLATE (zopfli-style) in pure JS. Input: the filtered bytes of one
// image. Output: one zlib stream (single deflate stream, possibly several
// dynamic/fixed blocks) that inflates to exactly the input. Deterministic: no clock,
// no randomness, no hash-map iteration order dependence.
//
// Design:
//  - The input is split into blocks of at most BLOCK bytes; each block is encoded
//    independently (own Huffman tables), matches never cross a block boundary.
//  - Per block: a greedy lazy tokenize estimates the Huffman code lengths, then one
//    optimal-parse pass (shortest-path DP) uses them as its cost model.
//  - The parse: cost[i] is the cheapest bit cost of encoding data[0..i); at each
//    position the longest match (hash chains, capped) is found and every length-code
//    boundary length of it is tried, plus the literal.
//  - Code lengths come from a Huffman build with zlib's overflow fix (max 15 bits).
//  - Each block is emitted with dynamic Huffman, or fixed Huffman when smaller.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
// Length symbol (257..285) for a match length, and its extra bits.
function lenSymbol(len) {
  let lo = 0, hi = 28;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (LEN_BASE[mid] <= len) lo = mid; else hi = mid - 1; }
  return lo;
}
function distSymbol(dist) {
  let lo = 0, hi = 29;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (DIST_BASE[mid] <= dist) lo = mid; else hi = mid - 1; }
  return lo;
}
// Lookup tables (the binary searches above are far too slow in the DP hot loop).
const LEN_SYM = new Uint8Array(259);
for (let l = 3; l <= 258; l++) LEN_SYM[l] = lenSymbol(l);
const DIST_SYM = new Uint8Array(32769);
for (let d = 1; d <= 32768; d++) DIST_SYM[d] = distSymbol(d);
// Lengths to try in the DP for a best match of length L: the longest, and the
// largest length of each length-code range below it (long matches: a short list).
const TRIALS = [];
for (let L = 0; L <= 258; L++) {
  const list = [];
  let prevL = -1;
  if (L >= 128) {
    for (const l of [L, 67, 35, 19, 11, 7, 3]) if (l >= 3 && l <= L && l !== prevL) { list.push(l); prevL = l; }
  } else {
    for (let c = 28; c >= 0; c--) {
      const rangeMax = LEN_BASE[c] + (LEN_EXTRA[c] === 0 ? 0 : (1 << LEN_EXTRA[c]) - 1);
      const l = Math.min(L, rangeMax);
      if (l < 3 || l === prevL) continue;
      prevL = l;
      list.push(l);
    }
  }
  TRIALS.push(list);
}
// Fixed-Huffman code lengths (DEFLATE spec).
const FIXED_LITLEN = new Uint8Array(288);
for (let i = 0; i < 288; i++) FIXED_LITLEN[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
const FIXED_DIST = new Uint8Array(32).fill(5);

// --- Huffman lengths from frequencies (heap build + zlib overflow fix, max 15) ---
function huffmanLengths(freq, maxLen) {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let used = 0;
  for (let i = 0; i < n; i++) if (freq[i] > 0) used++;
  if (used === 0) return lengths;
  if (used === 1) {
    for (let i = 0; i < n; i++) if (freq[i] > 0) { lengths[i] = 1; break; }
    return lengths;
  }
  // Heap of [freq, symbol-or-node]. Nodes are negative ids into `kids`.
  const kids = [];
  const heap = [];
  const push = (f, id) => {
    heap.push([f, id]);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heap[p][0] <= heap[i][0]) break;
      [heap[p], heap[i]] = [heap[i], heap[p]];
      i = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < heap.length && heap[l][0] < heap[m][0]) m = l;
        if (r < heap.length && heap[r][0] < heap[m][0]) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i], heap[m]];
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) if (freq[i] > 0) push(freq[i], i);
  while (heap.length > 1) {
    const a = pop(), b = pop();
    const id = -1 - kids.length;
    kids.push([a[1], b[1]]);
    push(a[0] + b[0], id);
  }
  const depth = new Int16Array(n);
  const walk = (id, d) => {
    if (id >= 0) { depth[id] = d; return; }
    const k = kids[-1 - id];
    walk(k[0], d + 1);
    walk(k[1], d + 1);
  };
  walk(heap[0][1], 0);
  // bl_count per length, then zlib's overflow fix (move leaves up from the deepest level).
  const blCount = new Int32Array(maxLen + 2);
  let overflow = 0;
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) continue;
    let d = depth[i];
    if (d > maxLen) { overflow++; d = maxLen; }
    blCount[d]++;
  }
  while (overflow > 0) {
    let bits = maxLen - 1;
    while (blCount[bits] === 0) bits--;
    blCount[bits]--;
    blCount[bits + 1] += 2;
    blCount[maxLen]--;
    overflow -= 2;
  }
  // Reassign lengths: shortest codes to the most frequent symbols.
  const order = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) order.push(i);
  order.sort((a, b) => freq[b] - freq[a] || a - b);
  let at = 0;
  for (let len = 1; len <= maxLen; len++) {
    for (let k = 0; k < blCount[len]; k++) lengths[order[at++]] = len;
  }
  return lengths;
}

function canonicalCodes(lengths) {
  const n = lengths.length;
  const maxLen = Math.max(0, ...lengths);
  const blCount = new Int32Array(maxLen + 1);
  for (let i = 0; i < n; i++) if (lengths[i] > 0) blCount[lengths[i]]++;
  const next = new Int32Array(maxLen + 1);
  let code = 0;
  for (let b = 1; b <= maxLen; b++) {
    code = (code + blCount[b - 1]) << 1;
    next[b] = code;
  }
  const codes = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const l = lengths[i];
    if (l > 0) codes[i] = next[l]++;
  }
  return codes;
}

// --- Bit writer (LSB-first, as DEFLATE wants) ---
class BitWriter {
  constructor() { this.bytes = []; this.acc = 0; this.nbits = 0; }
  write(code, len) {
    this.acc |= code << this.nbits;
    this.nbits += len;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  writeBitsReversed(code, len) {
    // DEFLATE Huffman codes are written most-significant-bit first.
    let rev = 0;
    for (let i = 0; i < len; i++) rev = (rev << 1) | ((code >> i) & 1);
    this.write(rev, len);
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

// --- Optimal parse of one block ---
function optimalParse(data, start, end, litLen, distLen, maxChain) {
  const n = end - start;
  const cost = new Float64Array(n + 1).fill(Infinity);
  const choiceLen = new Int16Array(n + 1); // 0 = literal, else match length
  const choiceDist = new Int32Array(n + 1);
  cost[0] = 0;
  // Hash chains over 3-byte sequences.
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => {
    const v = (data[start + i] << 16) ^ (data[start + i + 1] << 8) ^ data[start + i + 2];
    return ((Math.imul(v, 2654435761) >>> 16) & 0xffff);
  };
  // Cost of a literal / length symbol / distance symbol under the model.
  const litCost = new Float64Array(288);
  for (let i = 0; i < 288; i++) litCost[i] = litLen[i] === 0 ? 15 : litLen[i];
  const lenCost = new Float64Array(29);
  for (let c = 0; c < 29; c++) {
    const sym = 257 + c;
    lenCost[c] = (litLen[sym] === 0 ? 15 : litLen[sym]) + LEN_EXTRA[c];
  }
  const distCost = new Float64Array(30);
  for (let c = 0; c < 30; c++) distCost[c] = (distLen[c] === 0 ? 15 : distLen[c]) + DIST_EXTRA[c];

  for (let i = 0; i < n; i++) {
    const c0 = cost[i];
    if (c0 === Infinity) continue;
    // Literal transition.
    const lit = c0 + litCost[data[start + i]];
    if (lit < cost[i + 1]) {
      cost[i + 1] = lit;
      choiceLen[i + 1] = 0;
    }
    if (i + 3 > n) {
      // No match possible; still insert the position for completeness.
      if (i + 2 < n) {
        const h = hashAt(i);
        prev[i] = head[h];
        head[h] = i;
      }
      continue;
    }
    // Longest match search over the chain, best per distance bucket
    // (a shorter match at a cheap distance often beats the longest at a far one).
    const h = hashAt(i);
    let bestLen = 2;
    let bestDist = 0;
    const bLen = [2, 2, 2];
    const bDist = [0, 0, 0];
    let chain = maxChain;
    let p = head[h];
    const maxLen = Math.min(258, n - i);
    while (p !== -1 && chain-- > 0) {
      const dist = i - p;
      if (dist > 32768) break;
      // Compare the match; bail at the first differing byte.
      let l = 0;
      const lim = Math.min(maxLen, n - p);
      while (l < lim && data[start + p + l] === data[start + i + l]) l++;
      if (l > bestLen) {
        bestLen = l;
        bestDist = dist;
        if (l >= maxLen) break;
        if (l >= 32) chain = Math.min(chain, 8); // good match: stop searching soon
      }
      const b = dist <= 256 ? 0 : dist <= 4096 ? 1 : 2;
      if (l > bLen[b]) { bLen[b] = l; bDist[b] = dist; }
      p = prev[p];
    }
    // Insert this position into the chain.
    prev[i] = head[h];
    head[h] = i;
    if (bestLen < 3) continue;
    const cands = [[bestLen, bestDist]];
    for (let b = 0; b < 3; b++) {
      if (bLen[b] >= 3 && bDist[b] !== bestDist) cands.push([bLen[b], bDist[b]]);
    }
    for (const [bl, bd] of cands) {
      const dc = distCost[DIST_SYM[bd]];
      const trial = TRIALS[bl];
      for (let k = 0; k < trial.length; k++) {
        const l = trial[k];
        const cc = c0 + lenCost[LEN_SYM[l]] + dc;
        if (cc < cost[i + l]) {
          cost[i + l] = cc;
          choiceLen[i + l] = l;
          choiceDist[i + l] = bd;
        }
      }
    }
  }
  // Backtrack into tokens.
  const tokens = []; // {lit} or {len, dist}
  let i = n;
  while (i > 0) {
    const l = choiceLen[i];
    if (l === 0) {
      tokens.push(data[start + i - 1]);
      i--;
    } else {
      tokens.push({ len: l, dist: choiceDist[i] });
      i -= l;
    }
  }
  tokens.reverse();
  return tokens;
}

// Greedy tokenize with lazy matching (one match evaluation per position, no DP):
// fast enough to estimate the Huffman lengths for the DP's cost model.
function greedyParse(data, start, end, maxChain) {
  const n = end - start;
  const tokens = [];
  const head = new Int32Array(65536).fill(-1);
  const prev = new Int32Array(n).fill(-1);
  const hashAt = (i) => {
    const v = (data[start + i] << 16) ^ (data[start + i + 1] << 8) ^ data[start + i + 2];
    return ((Math.imul(v, 2654435761) >>> 16) & 0xffff);
  };
  const longestAt = (i) => {
    if (i + 3 > n) return null;
    const h = hashAt(i);
    let bestLen = 2, bestDist = 0;
    let chain = maxChain;
    let p = head[h];
    const maxLen = Math.min(258, n - i);
    while (p !== -1 && chain-- > 0) {
      const dist = i - p;
      if (dist > 32768) break;
      let l = 0;
      const lim = Math.min(maxLen, n - p);
      while (l < lim && data[start + p + l] === data[start + i + l]) l++;
      if (l > bestLen) {
        bestLen = l; bestDist = dist;
        if (l >= maxLen) break;
        if (l >= 32) chain = Math.min(chain, 8);
      }
      p = prev[p];
    }
    return bestLen >= 3 ? { len: bestLen, dist: bestDist } : null;
  };
  let i = 0;
  while (i < n) {
    const m = longestAt(i);
    let take = null;
    if (m !== null) {
      // Lazy: a longer match at i+1 beats this one.
      const m2 = longestAt(i + 1);
      if (m2 === null || m2.len <= m.len) take = m;
    }
    if (take !== null) {
      tokens.push(take);
      for (let k = 0; k < take.len; k++) {
        if (i + k + 2 < n) {
          const h = hashAt(i + k);
          prev[i + k] = head[h];
          head[h] = i + k;
        }
      }
      i += take.len;
    } else {
      tokens.push(data[start + i]);
      if (i + 2 < n) {
        const h = hashAt(i);
        prev[i] = head[h];
        head[h] = i;
      }
      i++;
    }
  }
  return tokens;
}

// Count literal/length and distance frequencies of a token list (plus end-of-block).
function countTokens(tokens) {
  const litFreq = new Int32Array(288);
  const distFreq = new Int32Array(32);
  for (const t of tokens) {
    if (typeof t === 'number') litFreq[t]++;
    else {
      litFreq[257 + lenSymbol(t.len)]++;
      distFreq[distSymbol(t.dist)]++;
    }
  }
  litFreq[256] = 1;
  // A block with no matches still needs one distance code, or the header is invalid.
  let anyDist = false;
  for (let i = 0; i < 30; i++) if (distFreq[i] > 0) { anyDist = true; break; }
  if (!anyDist) distFreq[0] = 1;
  return { litFreq, distFreq };
}

// Emit one block (dynamic Huffman unless fixed is smaller) into the bit writer.
function emitBlock(bw, tokens, isLast) {
  const { litFreq, distFreq } = countTokens(tokens);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  // Trim trailing zero lengths.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const litCodes = canonicalCodes(litLen);
  const distCodes = canonicalCodes(distLen);
  // Size of the dynamic header + body, vs fixed.
  const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  // RLE-encode the code lengths.
  const seq = [];
  const all = [];
  for (let i = 0; i < hlit; i++) all.push(litLen[i]);
  for (let i = 0; i < hdist; i++) all.push(distLen[i]);
  let j = 0;
  while (j < all.length) {
    const v = all[j];
    let run = 1;
    while (j + run < all.length && all[j + run] === v) run++;
    if (v === 0) {
      let left = run;
      while (left >= 11) {
        const take = Math.min(left, 138);
        seq.push([18, take]);
        left -= take;
      }
      if (left >= 3) { seq.push([17, left]); left = 0; }
      while (left-- > 0) seq.push([0, 0]);
    } else {
      seq.push([v, 0]);
      let left = run - 1;
      while (left >= 3) {
        const take = Math.min(left, 6);
        seq.push([16, take]);
        left -= take;
      }
      while (left-- > 0) seq.push([v, 0]);
    }
    j += run;
  }
  const clFreq = new Int32Array(19);
  for (const [s] of seq) clFreq[s]++;
  const clLen = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLen);
  let hclen = 19;
  while (hclen > 4 && clLen[CLEN_ORDER[hclen - 1]] === 0) hclen--;
  // Bit cost of the dynamic form.
  let dynBits = 3 + 5 + 5 + 4 + hclen * 3;
  for (const [s, extra] of seq) {
    dynBits += clLen[s];
    if (s === 16) dynBits += 2;
    else if (s === 17) dynBits += 3;
    else if (s === 18) dynBits += 7;
  }
  const bodyBits = (lc, dc) => {
    let b = 0;
    for (const t of tokens) {
      if (typeof t === 'number') b += lc[t];
      else {
        const s = lenSymbol(t.len);
        b += lc[257 + s] + LEN_EXTRA[s];
        const ds = distSymbol(t.dist);
        b += dc[ds] + DIST_EXTRA[ds];
      }
    }
    return b + lc[256];
  };
  dynBits += bodyBits(litLen, distLen);
  // Fixed form cost.
  const fixedBits = 3 + bodyBits(FIXED_LITLEN, FIXED_DIST);
  if (fixedBits <= dynBits) {
    bw.write(isLast ? 1 : 0, 1);
    bw.write(1, 2); // BTYPE 01
    writeTokens(bw, tokens, FIXED_LITLEN, canonicalCodes(FIXED_LITLEN), FIXED_DIST, canonicalCodes(FIXED_DIST));
    return;
  }
  bw.write(isLast ? 1 : 0, 1);
  bw.write(2, 2); // BTYPE 10
  bw.write(hlit - 257, 5);
  bw.write(hdist - 1, 5);
  bw.write(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) bw.write(clLen[CLEN_ORDER[k]], 3);
  for (const [s, extra] of seq) {
    bw.writeBitsReversed(clCodes[s], clLen[s]);
    if (s === 16) bw.write(extra - 3, 2);
    else if (s === 17) bw.write(extra - 3, 3);
    else if (s === 18) bw.write(extra - 11, 7);
  }
  writeTokens(bw, tokens, litLen, litCodes, distLen, distCodes);
}

function writeTokens(bw, tokens, litLen, litCodes, distLen, distCodes) {
  for (const t of tokens) {
    if (typeof t === 'number') {
      bw.writeBitsReversed(litCodes[t], litLen[t]);
    } else {
      const s = lenSymbol(t.len);
      bw.writeBitsReversed(litCodes[257 + s], litLen[257 + s]);
      if (LEN_EXTRA[s] > 0) bw.write(t.len - LEN_BASE[s], LEN_EXTRA[s]);
      const ds = distSymbol(t.dist);
      bw.writeBitsReversed(distCodes[ds], distLen[ds]);
      if (DIST_EXTRA[ds] > 0) bw.write(t.dist - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  bw.writeBitsReversed(litCodes[256], litLen[256]);
}

function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) { a += bytes[i]; b += a; }
    a %= 65521; b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

const BLOCK = 262144;

/** The zlib stream of `data` via the optimal parser (greedy cost model, one DP pass). */
function deflateOptimal(data) {
  const bw = new BitWriter();
  let at = 0;
  while (at < data.length) {
    const end = Math.min(data.length, at + BLOCK);
    const last = end === data.length;
    const greedy = greedyParse(data, at, end, 128);
    const { litFreq, distFreq } = countTokens(greedy);
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    const tokens = optimalParse(data, at, end, litLen, distLen, 128);
    emitBlock(bw, tokens, last);
    at = end;
  }
  const body = bw.finish();
  const out = new Uint8Array(2 + body.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(body, 2);
  new DataView(out.buffer).setUint32(2 + body.length, adler32(data));
  return out;
}

// ---------------------------------------------------------------- main
// Outputs must be readable by every user (the grader collects them as another user):
// files 0644, directories 0755, whatever the umask is.
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  const dir = join(O, id);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'image.png');
  writeFileSync(file, squeezePng(image.rgba, image.width, image.height));
  chmodSync(file, 0o644);
  chmodSync(dir, 0o755);
}
