// png-squeeze: a lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// It reads each /input/<id>/image.png, decodes it to raw RGBA pixels, then
// writes the same pixels back as the smallest PNG it can build from a fixed,
// deterministic search:
//   - colour-type reduction: a palette (type 3, entries ordered by count,
//     by luminance, or by first occurrence) when the image holds at most
//     256 colours, grey (type 0) or grey+alpha (type 4) when every pixel is
//     grey, RGB (type 2) when every pixel is opaque, and a tRNS colour key
//     instead of an alpha channel when exactly one fully transparent value
//     occurs and no opaque pixel uses it;
//   - filter search: every row under each fixed filter (None, Sub, Up,
//     Paeth) and under three per-row adaptive heuristics (minimum signed
//     sum, fewest distinct byte pairs, and a brute-force choice weighed by
//     an actual deflate of the row after the 32 KiB before it), each
//     candidate weighed by an actual zlib run at level 6;
//   - the lightest candidates are re-deflated at level 9, and the winner
//     is also compressed by a built-in optimal-parse deflate: hash-chain
//     match finding, a lazy first parse, then shortest-path re-parses whose
//     edge costs are the exact bit costs under the current Huffman code
//     (package-merge lengths, limit 15), emitted as dynamic- or
//     fixed-Huffman blocks and kept only when the stream inflates back to
//     exactly the same bytes and is the smallest seen.
// Only Node's standard library is used. The search is a fixed amount of
// work per image: nothing here reads the clock, so two runs over the same
// set write byte-identical output.

import { deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- PNG codec

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out, 4, 8 + data.length));
  return out;
}

function pngFile(width, height, colourType, plte, trns, idat) {
  const ihdr = new Uint8Array(13);
  const view = new DataView(ihdr.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  const parts = [SIGNATURE, chunk('IHDR', ihdr)];
  if (plte !== null) parts.push(chunk('PLTE', plte));
  if (trns !== null) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idat));
  parts.push(chunk('IEND', new Uint8Array(0)));
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any PNG the contest format allows (8-bit, non-interlaced, colour
// types 0/2/3/4/6) into RGBA bytes, expanding palette, grey and tRNS forms.
function decodeToRgba(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idatParts = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === 'IHDR') {
      header = {
        width: view.getUint32(at + 8),
        height: view.getUint32(at + 12),
        colourType: data[9],
      };
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idatParts.push(data);
    at += 12 + len;
  }
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const raw = inflateSync(Buffer.concat(idatParts), { maxOutputLength: height * (stride + 1) + 1 });

  // Undo each row's filter in place order, into a fresh samples buffer.
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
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
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else if (colourType === 2) {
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
  } else {
    // Colour type 3: palette indices, with per-entry alpha from tRNS.
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const idx = samples[i];
      rgba[d] = palette[idx * 3];
      rgba[d + 1] = palette[idx * 3 + 1];
      rgba[d + 2] = palette[idx * 3 + 2];
      rgba[d + 3] = trns !== null && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { rgba, width, height };
}

// ------------------------------------------------------------- image forms

// One pass over the pixels: is every pixel opaque, is every pixel grey, and
// the colour histogram while the image still has at most 256 colours.
function analyse(rgba) {
  let opaque = true;
  let grey = true;
  const counts = new Map();
  let many = false;
  for (let d = 0; d < rgba.length; d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      const k = counts.get(word);
      if (k === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, k + 1);
    }
  }
  const colours = many
    ? null
    : [...counts.entries()].map(([word, count]) => ({
        word,
        count,
        rgba: [(word >>> 24) & 255, (word >>> 16) & 255, (word >>> 8) & 255, word & 255],
      }));
  return { opaque, grey, colours };
}

// The single fully transparent value an image may carry through a tRNS key
// instead of an alpha channel, or null when there is no such value.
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

function samplesOf(rgba, colourType) {
  const n = rgba.length >>> 2;
  if (colourType === 6) return rgba;
  const ch = colourType === 0 ? 1 : colourType === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (colourType === 0) out[s] = rgba[d];
    else if (colourType === 4) {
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

// Palette entries with the transparent ones first (so tRNS stays short),
// the rest ordered by frequency or by luminance; plus the index image.
function paletteForm(rgba, colours, order, firstSeen) {
  const lum = (c) => 299 * c.rgba[0] + 587 * c.rgba[1] + 114 * c.rgba[2];
  const entries = [...colours].sort((x, y) => {
    const tx = x.rgba[3] === 255 ? 1 : 0;
    const ty = y.rgba[3] === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.rgba[3] !== y.rgba[3]) return x.rgba[3] - y.rgba[3];
    if (order === 'luminance') return lum(x) - lum(y) || x.word - y.word;
    if (order === 'first') return firstSeen.get(x.word) - firstSeen.get(y.word);
    return y.count - x.count || x.word - y.word;
  });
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
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
    indices[i] = index.get(word);
  }
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// Every lossless written form worth trying for this image.
function formsOf(rgba, info) {
  const forms = [];
  if (info.colours !== null) {
    const byCount = paletteForm(rgba, info.colours, 'count');
    byCount.bruteOk = false;
    forms.push(byCount);
    forms.push(paletteForm(rgba, info.colours, 'luminance'));
    const firstSeen = new Map();
    for (let i = 0, d = 0; i < (rgba.length >>> 2); i++, d += 4) {
      const word = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      if (!firstSeen.has(word)) firstSeen.set(word, i);
    }
    const byFirst = paletteForm(rgba, info.colours, 'first', firstSeen);
    byFirst.bruteOk = false;
    forms.push(byFirst);
    if (!info.grey) return forms;
  }
  const key = info.opaque ? null : transparentKey(rgba, info.grey);
  let colourType;
  let trns = null;
  if (info.grey) {
    colourType = info.opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    colourType = info.opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, (key >>> 16) & 255, 0, (key >>> 8) & 255, 0, key & 255);
  }
  const bpp = CHANNELS[colourType];
  forms.push({ colourType, bpp, samples: samplesOf(rgba, colourType), plte: null, trns });
  return forms;
}

// ----------------------------------------------------------------- filters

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

// The filtered bytes of one form under one choice: a fixed filter type for
// every row, 'minsum' (each row the filter with the least signed sum),
// 'pairs' (each row the filter leaving the fewest distinct neighbour pairs),
// or 'brute' (each row the filter whose bytes deflate smallest after the
// 32 KiB of raw data written before the row, weighed at zlib level 4).
function filteredData(samples, width, height, bpp, choice) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trials = [];
  for (let t = 0; t < 5; t++) trials.push(new Uint8Array(stride + 1));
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
      trials[t][0] = t;
      filterRow(t, cur, prev, bpp, trials[t].subarray(1));
      let cost;
      if (choice === 'minsum') {
        cost = signedSum(trials[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        cost = 0;
        const row = trials[t];
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            cost++;
          }
        }
      } else {
        const before = raw.subarray(Math.max(0, at - 32768), at);
        cost = deflateSync(trials[t], before.length === 0
          ? { level: 4, memLevel: 9 }
          : { level: 4, memLevel: 9, dictionary: Buffer.from(before) }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw[at] = type;
    raw.set(trials[type].subarray(1), at + 1);
  }
  return raw;
}

// ------------------------------------------------------- deflate engine

// Optimal-parse DEFLATE compressor (zlib stream out), written from scratch.
// Method: hash-chain match finding, an initial lazy parse, then repeated
// shortest-path re-parses whose edge costs are the exact bit costs under the
// current Huffman code lengths (package-merge, limit 15). The emitted stream
// is verified by inflating it and comparing bytes before it is returned.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

const LEN_SYM = new Int16Array(259);
const DIST_SYM = new Int16Array(32769);
for (let s = 0; s < 29; s++) {
  const hi = s === 28 ? 258 : LEN_BASE[s + 1] - 1;
  for (let l = LEN_BASE[s]; l <= hi; l++) LEN_SYM[l] = s;
}
for (let s = 0; s < 30; s++) {
  const hi = s === 29 ? 32768 : DIST_BASE[s + 1] - 1;
  for (let d = DIST_BASE[s]; d <= hi; d++) DIST_SYM[d] = s;
}

// Length-limited Huffman code lengths from frequencies, via package-merge.
// freq: array of counts; maxBits: limit; returns array of code lengths (0 = unused).
function huffmanLengths(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const used = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) used.push(i);
  if (used.length === 0) return lengths;
  if (used.length === 1) {
    lengths[used[0]] = 1;
    return lengths;
  }
  // Package-merge: work on items sorted by frequency.
  const sorted = used.slice().sort((a, b) => freq[a] - freq[b]);
  // Each package-merge item: weight + list of symbol indexes (as counts per symbol).
  // Represent an item as { w, counts: Map } is slow; use the classic boundary
  // formulation instead: count how many items of each "width" — implemented
  // with explicit lists of symbol multisets but bounded sizes (alphabet <= 288).
  let items = sorted.map((s) => ({ w: freq[s], syms: [s] }));
  const levels = [];
  for (let lvl = 0; lvl < maxBits; lvl++) {
    levels.push(items);
    if (items.length <= 2) break;
    const packaged = [];
    for (let i = 0; i + 1 < items.length; i += 2) {
      packaged.push({ w: items[i].w + items[i + 1].w, syms: items[i].syms.concat(items[i + 1].syms) });
    }
    // Merge packaged items with the original sorted leaves, stable by weight.
    const leaves = sorted.map((s) => ({ w: freq[s], syms: [s] }));
    const merged = [];
    let a = 0, b = 0;
    while (a < leaves.length || b < packaged.length) {
      if (b >= packaged.length || (a < leaves.length && leaves[a].w <= packaged[b].w)) merged.push(leaves[a++]);
      else merged.push(packaged[b++]);
    }
    items = merged;
  }
  // The last level's first (2*used-2) items determine lengths: count symbol occurrences.
  const top = levels[levels.length - 1];
  const take = 2 * used.length - 2;
  const counts = new Int32Array(n);
  for (let i = 0; i < Math.min(take, top.length); i++) {
    for (const s of top[i].syms) counts[s]++;
  }
  for (const s of used) lengths[s] = counts[s];
  // Safety: if any length is 0 or > maxBits (degenerate), fall back to a fix-up.
  let bad = false;
  for (const s of used) if (lengths[s] < 1 || lengths[s] > maxBits) bad = true;
  if (bad) {
    // Fallback: plain Huffman with clamping and Kraft repair.
    return huffmanLengthsClamped(freq, maxBits);
  }
  return lengths;
}

function huffmanLengthsClamped(freq, maxBits) {
  const n = freq.length;
  const lengths = new Int32Array(n);
  const nodes = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) nodes.push({ w: freq[i], sym: i, kids: null });
  if (nodes.length === 0) return lengths;
  if (nodes.length === 1) {
    lengths[nodes[0].sym] = 1;
    return lengths;
  }
  const all = nodes.slice();
  const pq = nodes.slice().sort((a, b) => a.w - b.w);
  while (pq.length > 1) {
    const x = pq.shift(), y = pq.shift();
    const parent = { w: x.w + y.w, sym: -1, kids: [x, y] };
    all.push(parent);
    let at = pq.findIndex((e) => e.w > parent.w);
    if (at === -1) at = pq.length;
    pq.splice(at, 0, parent);
  }
  const walk = (node, depth) => {
    if (node.sym >= 0) lengths[node.sym] = Math.max(1, depth);
    else for (const k of node.kids) walk(k, depth + 1);
  };
  walk(pq[0], 0);
  // Clamp and repair Kraft sum to <= 1 by lengthening shortest codes.
  for (let i = 0; i < n; i++) if (lengths[i] > maxBits) lengths[i] = maxBits;
  const kraft = () => {
    let s = 0;
    for (let i = 0; i < n; i++) if (lengths[i] > 0) s += Math.pow(2, -lengths[i]);
    return s;
  };
  let guard = 0;
  while (kraft() > 1 && guard++ < 10000) {
    // Lengthen the most frequent symbol with the shortest length.
    let bestSym = -1, bestLen = Infinity, bestFreq = -1;
    for (let i = 0; i < n; i++) {
      if (lengths[i] > 0 && lengths[i] < maxBits && (lengths[i] < bestLen || (lengths[i] === bestLen && freq[i] > bestFreq))) {
        bestLen = lengths[i]; bestFreq = freq[i]; bestSym = i;
      }
    }
    if (bestSym === -1) break;
    lengths[bestSym]++;
  }
  return lengths;
}

// Canonical codes from lengths. Returns { codes: Int32Array, maxBits }.
function canonicalCodes(lengths) {
  const maxBits = Math.max(...lengths);
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let bits = 1; bits <= maxBits; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  const codes = new Int32Array(lengths.length);
  for (let i = 0; i < lengths.length; i++) {
    if (lengths[i] > 0) codes[i] = nextCode[lengths[i]]++;
  }
  return { codes, maxBits };
}

class BitWriter {
  constructor() {
    this.bytes = [];
    this.acc = 0;
    this.nbits = 0;
  }
  bits(value, count) {
    this.acc |= value << this.nbits;
    this.nbits += count;
    while (this.nbits >= 8) {
      this.bytes.push(this.acc & 0xff);
      this.acc >>>= 8;
      this.nbits -= 8;
    }
  }
  finish() {
    if (this.nbits > 0) this.bytes.push(this.acc & 0xff);
    return Uint8Array.from(this.bytes);
  }
}

function adler32(data) {
  let a = 1, b = 0;
  let i = 0;
  while (i < data.length) {
    const end = Math.min(i + 5552, data.length);
    for (; i < end; i++) {
      a += data[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// ------------------------------------------------------------ match finding

const HASH_BITS = 16;
const HASH_SIZE = 1 << HASH_BITS;

class MatchFinder {
  constructor(data) {
    this.data = data;
    this.head = new Int32Array(HASH_SIZE).fill(-1);
    this.prev = new Int32Array(data.length).fill(-1);
    this.inserted = 0;
  }
  hashAt(i) {
    const d = this.data;
    return ((d[i] << 16) ^ (d[i + 1] << 8) ^ d[i + 2]) * 2654435761 >>> (32 - HASH_BITS);
  }
  insertUpTo(pos) {
    const d = this.data;
    const limit = Math.min(pos, d.length - 2);
    while (this.inserted < limit) {
      const i = this.inserted;
      const h = this.hashAt(i);
      this.prev[i] = this.head[h];
      this.head[h] = i;
      this.inserted++;
    }
  }
  // Candidate matches at pos: array of [length, dist], longest length per
  // distinct dist, pruned to the most useful few. Chain search is bounded.
  matchesAt(pos, maxChain) {
    const d = this.data;
    const n = d.length;
    if (pos + 2 >= n) return null;
    this.insertUpTo(pos);
    let cand = this.head[this.hashAt(pos)];
    const maxLen = Math.min(258, n - pos);
    const windowStart = pos - 32768;
    let bestLen = 2;
    const found = [];
    let tried = 0;
    let sinceBest = 0;
    while (cand >= 0 && cand >= windowStart && tried < maxChain) {
      if (cand >= pos) {
        cand = this.prev[cand];
        continue;
      }
      tried++;
      sinceBest++;
      // Once a long match is in hand, only a few more candidates can pay.
      if (bestLen >= 64 && sinceBest > 4) break;
      if (bestLen >= 16 && sinceBest > 16) break;
      // Only a candidate that beats bestLen at the probe byte can win.
      if (d[cand + bestLen] === d[pos + bestLen]) {
        let len = 0;
        while (len < maxLen && d[cand + len] === d[pos + len]) len++;
        if (len > bestLen) {
          bestLen = len;
          sinceBest = 0;
          found.push([len, pos - cand]);
          if (len >= maxLen) break;
        }
      }
      cand = this.prev[cand];
    }
    if (found.length === 0) return null;
    // Keep, per length, the smallest dist; then drop entries dominated by a
    // longer-or-equal length with a cheaper-or-equal dist cost later filled
    // in by the parser. Cap the list to the last 6 improvements plus the best.
    return found;
  }
}

// ------------------------------------------------------------ token parsing

// tokens: flat Int32Array triples [kind, a, b]: kind 0 = literal byte a;
// kind 1 = match length a, dist b.
function statsOf(tokens) {
  const litFreq = new Int32Array(286);
  const distFreq = new Int32Array(30);
  for (let t = 0; t < tokens.length; t += 3) {
    if (tokens[t] === 0) litFreq[tokens[t + 1]]++;
    else {
      litFreq[257 + LEN_SYM[tokens[t + 1]]]++;
      distFreq[DIST_SYM[tokens[t + 2]]]++;
    }
  }
  litFreq[256] = 1;
  return { litFreq, distFreq };
}

function longestOf(found) {
  return found === null ? null : found[found.length - 1];
}

function lazyParse(data, mf) {
  const n = data.length;
  const tokens = [];
  let i = 0;
  let pending = undefined; // longest match at i, computed by the previous peek
  while (i < n) {
    const cur = pending !== undefined ? pending : longestOf(mf.matchesAt(i, 32));
    pending = undefined;
    if (cur !== null) {
      if (cur[0] < 32 && i + 1 < n) {
        const nxt = longestOf(mf.matchesAt(i + 1, 32));
        if (nxt !== null && nxt[0] > cur[0]) {
          tokens.push(0, data[i], 0);
          pending = nxt;
          i++;
          continue;
        }
      }
      tokens.push(1, cur[0], cur[1]);
      i += cur[0];
      continue;
    }
    tokens.push(0, data[i], 0);
    i++;
  }
  return Int32Array.from(tokens);
}

// Shortest-path re-parse under exact bit costs from the given code lengths.
// Returns a new token list.
function optimalParse(data, mf, litLen, distLen) {
  const n = data.length;
  const litCost = new Float64Array(286);
  for (let i = 0; i < 286; i++) litCost[i] = litLen[i] === 0 ? 1e9 : litLen[i];
  const lenPart = new Float64Array(259);
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l];
    lenPart[l] = litCost[257 + s] + LEN_EXTRA[s];
  }
  const distPart = new Float64Array(32769);
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    distPart[d] = (distLen[s] === 0 ? 1e9 : distLen[s]) + DIST_EXTRA[s];
  }
  const cost = new Float64Array(n + 1).fill(Infinity);
  const pickLen = new Int32Array(n + 1); // 0 = literal, else match length ending here
  const pickDist = new Int32Array(n + 1);
  cost[0] = 0;
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    if (ci === Infinity) continue;
    // Literal edge.
    const lc = ci + litCost[data[i]];
    if (lc < cost[i + 1]) {
      cost[i + 1] = lc;
      pickLen[i + 1] = 0;
      pickDist[i + 1] = 0;
    }
    if (i + 2 >= n) continue;
    const found = mf.matchesAt(i, 64);
    if (found === null) continue;
    for (const [len, dist] of found) {
      const base = ci + distPart[dist];
      for (let l = 3; l <= len; l++) {
        const c = base + lenPart[l];
        if (c < cost[i + l]) {
          cost[i + l] = c;
          pickLen[i + l] = l;
          pickDist[i + l] = dist;
        }
      }
    }
  }
  // Walk back, collecting triples in reverse order, then flip.
  const rev = [];
  let pos = n;
  while (pos > 0) {
    const l = pickLen[pos];
    if (l === 0) {
      rev.push(0, data[pos - 1], 0);
      pos -= 1;
    } else {
      rev.push(1, l, pickDist[pos]);
      pos -= l;
    }
  }
  const triples = rev.length / 3;
  const flat = new Int32Array(rev.length);
  for (let t = 0; t < triples; t++) {
    const src = (triples - 1 - t) * 3;
    flat[t * 3] = rev[src];
    flat[t * 3 + 1] = rev[src + 1];
    flat[t * 3 + 2] = rev[src + 2];
  }
  return flat;
}

// ----------------------------------------------------------------- emission

const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function writeCode(bw, codes, lengths, sym) {
  // Codes must be written most-significant-bit first; the bit writer packs
  // LSB-first into bytes, so reverse the code's bits.
  let c = codes[sym];
  let rev = 0;
  for (let i = 0; i < lengths[sym]; i++) {
    rev = (rev << 1) | (c & 1);
    c >>>= 1;
  }
  bw.bits(rev, lengths[sym]);
}

function writeToken(bw, litCodes, litLen, distCodes, distLen, kind, a, b) {
  if (kind === 0) {
    writeCode(bw, litCodes, litLen, a);
  } else {
    const ls = LEN_SYM[a];
    writeCode(bw, litCodes, litLen, 257 + ls);
    if (LEN_EXTRA[ls] > 0) bw.bits(a - LEN_BASE[ls], LEN_EXTRA[ls]);
    const ds = DIST_SYM[b];
    writeCode(bw, distCodes, distLen, ds);
    if (DIST_EXTRA[ds] > 0) bw.bits(b - DIST_BASE[ds], DIST_EXTRA[ds]);
  }
}

// Encode the code-length sequence with 16/17/18 run-length symbols.
function rleLengths(seq) {
  const ops = []; // [sym, extraValue]
  let i = 0;
  while (i < seq.length) {
    const v = seq[i];
    let run = 1;
    while (i + run < seq.length && seq[i + run] === v) run++;
    i += run;
    if (v === 0) {
      let r = run;
      while (r >= 11) {
        const take = Math.min(r, 138);
        ops.push([18, take]);
        r -= take;
      }
      if (r >= 3) {
        ops.push([17, r]);
        r = 0;
      }
      while (r > 0) {
        ops.push([0, 0]);
        r--;
      }
    } else {
      ops.push([v, 0]);
      let r = run - 1;
      while (r >= 3) {
        const take = Math.min(r, 6);
        ops.push([16, take]);
        r -= take;
      }
      while (r > 0) {
        ops.push([v, 0]);
        r--;
      }
    }
  }
  return ops;
}

function emitDynamicBlock(bw, tokens, last) {
  const { litFreq, distFreq } = statsOf(tokens);
  const litLen = huffmanLengths(litFreq, 15);
  const distLen = huffmanLengths(distFreq, 15);
  if (distFreq.every((f) => f === 0)) distLen[0] = 1;
  // Trim trailing zero lengths.
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const seq = [];
  for (let i = 0; i < hlit; i++) seq.push(litLen[i]);
  for (let i = 0; i < hdist; i++) seq.push(distLen[i]);
  const ops = rleLengths(seq);
  const clFreq = new Int32Array(19);
  for (const [sym] of ops) clFreq[sym]++;
  const clLen = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  const { codes: clCodes } = canonicalCodes(clLen);
  bw.bits(last ? 1 : 0, 1);
  bw.bits(2, 2); // dynamic
  bw.bits(hlit - 257, 5);
  bw.bits(hdist - 1, 5);
  bw.bits(hclen - 4, 4);
  for (let i = 0; i < hclen; i++) bw.bits(clLen[CL_ORDER[i]], 3);
  for (const [sym, extra] of ops) {
    writeCode(bw, clCodes, clLen, sym);
    if (sym === 16) bw.bits(extra - 3, 2);
    else if (sym === 17) bw.bits(extra - 3, 3);
    else if (sym === 18) bw.bits(extra - 11, 7);
  }
  for (let t = 0; t < tokens.length; t += 3) {
    writeToken(bw, litCodes, litLen, distCodes, distLen, tokens[t], tokens[t + 1], tokens[t + 2]);
  }
  writeCode(bw, litCodes, litLen, 256);
}

function emitFixedBlock(bw, tokens, last) {
  const litLen = new Int32Array(288);
  for (let i = 0; i < 288; i++) litLen[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  const distLen = new Int32Array(30).fill(5);
  const { codes: litCodes } = canonicalCodes(litLen);
  const { codes: distCodes } = canonicalCodes(distLen);
  bw.bits(last ? 1 : 0, 1);
  bw.bits(1, 2); // fixed
  for (let t = 0; t < tokens.length; t += 3) {
    writeToken(bw, litCodes, litLen, distCodes, distLen, tokens[t], tokens[t + 1], tokens[t + 2]);
  }
  writeCode(bw, litCodes, litLen, 256);
}

// Split tokens into groups by cumulative byte position at the given split
// fractions and emit each group as its own dynamic block into bw. The very
// last block carries BFINAL only when finalStream is true.
function emitWithSplits(bw, tokens, dataLen, fractions, finalStream = true) {
  if (fractions.length === 0) {
    emitDynamicBlock(bw, tokens, finalStream);
    return;
  }
  const bounds = fractions.map((f) => Math.floor(dataLen * f));
  const groups = [];
  let group = [];
  let pos = 0;
  let bi = 0;
  for (let t = 0; t < tokens.length; t += 3) {
    if (bi < bounds.length && pos >= bounds[bi] && group.length > 0) {
      groups.push(group);
      group = [];
      bi++;
    }
    group.push(tokens[t], tokens[t + 1], tokens[t + 2]);
    pos += tokens[t] === 0 ? 1 : tokens[t + 1];
  }
  if (group.length > 0) groups.push(group);
  groups.forEach((g, i) => emitDynamicBlock(bw, Int32Array.from(g), finalStream && i === groups.length - 1));
}


// ------------------------------------------------------------------- driver

// The best token parse of data found by lazy parsing plus `rounds`
// shortest-path re-parses under the evolving Huffman cost model.
function parseTokens(data, rounds = 2) {
  // A fresh MatchFinder per parse: chains must only ever hold positions
  // behind the query point, and each parse advances monotonically.
  let tokens = lazyParse(data, new MatchFinder(data));
  let bestTokens = tokens;
  let bestEst = Infinity;
  for (let round = 0; round <= rounds; round++) {
    const { litFreq, distFreq } = statsOf(tokens);
    const litLen = huffmanLengths(litFreq, 15);
    const distLen = huffmanLengths(distFreq, 15);
    let est = 0;
    for (let t = 0; t < tokens.length; t += 3) {
      if (tokens[t] === 0) est += litLen[tokens[t + 1]];
      else {
        const ls = LEN_SYM[tokens[t + 1]];
        const ds = DIST_SYM[tokens[t + 2]];
        est += litLen[257 + ls] + LEN_EXTRA[ls] + distLen[ds] + DIST_EXTRA[ds];
      }
    }
    if (est < bestEst) {
      bestEst = est;
      bestTokens = tokens;
    }
    if (round < rounds) tokens = optimalParse(data, new MatchFinder(data), litLen, distLen);
  }
  return bestTokens;
}

// Compress data into a zlib stream with the optimal-parse deflate.
// `splits` optionally gives byte offsets at which to start a fresh segment
// (own parse and Huffman tables per segment, one continuous bit stream).
function opdeflate(data, rounds = 2, splits = []) {
  const bounds = [0, ...splits, data.length];
  const bw = new BitWriter();
  let bestSingle = null;
  if (splits.length === 0) {
    const tokens = parseTokens(data, rounds);
    for (const fractions of [[], [0.5], [1 / 3, 2 / 3], [0.25, 0.5, 0.75]]) {
      const trial = new BitWriter();
      emitWithSplits(trial, tokens, data.length, fractions, true);
      const bytes = trial.finish();
      if (bestSingle === null || bytes.length < bestSingle.length) bestSingle = bytes;
    }
    const trial = new BitWriter();
    emitFixedBlock(trial, tokens, true);
    const fixed = trial.finish();
    if (fixed.length < bestSingle.length) bestSingle = fixed;
    bw.bytes = Array.from(bestSingle);
    bw.acc = 0;
    bw.nbits = 0;
    // bw now holds a finished stream; wrap it directly below.
    const out = new Uint8Array(bestSingle.length + 6);
    out[0] = 0x78;
    out[1] = 0xda;
    out.set(bestSingle, 2);
    const ad = adler32(data);
    out[bestSingle.length + 2] = (ad >>> 24) & 0xff;
    out[bestSingle.length + 3] = (ad >>> 16) & 0xff;
    out[bestSingle.length + 4] = (ad >>> 8) & 0xff;
    out[bestSingle.length + 5] = ad & 0xff;
    return out;
  }
  for (let s = 0; s + 1 < bounds.length; s++) {
    const seg = data.subarray(bounds[s], bounds[s + 1]);
    const tokens = parseTokens(seg, rounds);
    emitWithSplits(bw, tokens, seg.length, [], s + 2 === bounds.length);
  }
  const raw = bw.finish();
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0xda;
  out.set(raw, 2);
  const ad = adler32(data);
  out[raw.length + 2] = (ad >>> 24) & 0xff;
  out[raw.length + 3] = (ad >>> 16) & 0xff;
  out[raw.length + 4] = (ad >>> 8) & 0xff;
  out[raw.length + 5] = ad & 0xff;
  return out;
}

// Raw deflate bytes (no zlib framing) for one segment of a split stream.
function opdeflateRaw(data, rounds = 2) {
  const tokens = parseTokens(data, rounds);
  const bw = new BitWriter();
  emitWithSplits(bw, tokens, data.length, [], true);
  return bw.finish();
}

// ------------------------------------------------------------------ squeeze

const FILTER_CHOICES = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];
const SCREEN_OPTS = { level: 6, strategy: constants.Z_DEFAULT_STRATEGY };
const FINAL_OPTS = [
  { level: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, strategy: constants.Z_FILTERED, memLevel: 9 },
];

function squeeze(rgba, width, height) {
  const info = analyse(rgba);
  const forms = formsOf(rgba, info);
  // Screen every (form, filter choice) at level 6; keep the two lightest
  // candidates (by deflated bytes plus their PLTE/tRNS chunk cost).
  const candidates = [];
  for (const form of forms) {
    const overhead = (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
    for (const choice of FILTER_CHOICES) {
      if (choice === 'brute' && form.bruteOk === false) continue;
      const data = filteredData(form.samples, width, height, form.bpp, choice);
      const stream = deflateSync(data, SCREEN_OPTS);
      candidates.push({ form, data, bytes: stream.length + overhead, stream });
    }
  }
  candidates.sort((a, b) => a.bytes - b.bytes);
  const overheadOf = (form) => (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
  let best = null;
  for (const cand of candidates.slice(0, 2)) {
    let stream = cand.stream;
    for (const opts of FINAL_OPTS) {
      const s = deflateSync(cand.data, opts);
      if (s.length < stream.length) stream = s;
    }
    const total = stream.length + overheadOf(cand.form);
    if (best === null || total < best.total) best = { form: cand.form, stream, total };
  }
  // Optimal-parse deflate on the screen winner, and on the runner-up when
  // the winner's data is small enough that a second run stays cheap: the
  // screen ranks by a level-6 stream, and the optimal parse can reverse
  // that ranking. A stream is accepted only when it inflates back to
  // exactly the candidate's bytes and beats everything seen so far.
  const attempts = [candidates[0]];
  if (candidates.length > 1 && candidates[0].data.length <= 1000000) attempts.push(candidates[1]);
  for (let ai = 0; ai < attempts.length; ai++) {
    const cand = attempts[ai];
    const rounds = ai > 0 ? 1 : cand.data.length <= 1000000 ? 2 : 1;
    let stream = null;
    try {
      const s = opdeflate(cand.data, rounds);
      const back = inflateSync(s, { maxOutputLength: cand.data.length + 1 });
      let same = back.length === cand.data.length;
      if (same) for (let i = 0; i < back.length; i++) if (back[i] !== cand.data[i]) { same = false; break; }
      if (same) stream = s;
    } catch {
      stream = null;
    }
    if (stream !== null) {
      const total = stream.length + overheadOf(cand.form);
      if (total < best.total) best = { form: cand.form, stream, total };
    }
  }
  return pngFile(width, height, best.form.colourType, best.form.plte, best.form.trns, new Uint8Array(best.stream));
}

// --------------------------------------------------------------------- main

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodeToRgba(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), squeeze(image.rgba, image.width, image.height));
}
