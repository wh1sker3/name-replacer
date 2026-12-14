/**
 * WOFF2 → sfnt (W3C WOFF2 spec). Brotli comes from the platform (DecompressionStream);
 * the rest is undoing the glyf/loca and hmtx transforms.
 */
import { MAX_SFNT_BYTES, Reader, Writer, decompress } from './binary.ts';
import type { Sfnt } from './sfnt.ts';

const KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT',
  'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH',
  'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar',
  'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
];

/** Sequential reader over a byte stream. */
class Stream {
  private r: Reader;
  pos: number;
  readonly end: number;
  constructor(bytes: Uint8Array, start = 0, length = bytes.length - start) {
    this.r = new Reader(bytes);
    this.pos = start;
    this.end = start + length;
  }
  private need(n: number) {
    if (this.pos + n > this.end) throw new RangeError('WOFF2 stream overrun');
  }
  u8() {
    this.need(1);
    return this.r.u8(this.pos++);
  }
  u16() {
    this.need(2);
    const v = this.r.u16(this.pos);
    this.pos += 2;
    return v;
  }
  i16() {
    this.need(2);
    const v = this.r.i16(this.pos);
    this.pos += 2;
    return v;
  }
  u32() {
    this.need(4);
    const v = this.r.u32(this.pos);
    this.pos += 4;
    return v;
  }
  bytes(n: number) {
    this.need(n);
    const b = this.r.slice(this.pos, n);
    this.pos += n;
    return b;
  }
  base128() {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      if (i === 0 && b === 0x80) throw new Error('WOFF2: leading zero in UIntBase128');
      if (v & 0xfe000000) throw new Error('WOFF2: UIntBase128 overflow');
      v = (v << 7) | (b & 0x7f);
      if (!(b & 0x80)) return v >>> 0;
    }
    throw new Error('WOFF2: UIntBase128 too long');
  }
  u255() {
    const code = this.u8();
    if (code === 253) return this.u16();
    if (code === 255) return this.u8() + 253;
    if (code === 254) return this.u8() + 506;
    return code;
  }
}

interface Entry {
  tag: string;
  transform: number;
  origLength: number;
  length: number; // bytes in the decompressed stream
}

export async function parseWoff2(bytes: Uint8Array): Promise<Sfnt> {
  const s = new Stream(bytes);
  s.u32(); // 'wOF2'
  const flavor = s.u32();
  if (flavor === 0x74746366) throw new Error('WOFF2 font collections are not supported');
  s.u32(); // length
  const numTables = s.u16();
  s.u16(); // reserved
  s.u32(); // totalSfntSize
  const compressedSize = s.u32();
  s.pos += 2 + 2 + 4 + 4 + 4 + 4 + 4; // versions, metadata, private

  const entries: Entry[] = [];
  for (let i = 0; i < numTables; i++) {
    const flags = s.u8();
    const tag = (flags & 0x3f) === 0x3f ? String.fromCharCode(...s.bytes(4)) : KNOWN_TAGS[flags & 0x3f];
    const transform = flags >> 6;
    const origLength = s.base128();
    const transformed = tag === 'glyf' || tag === 'loca' ? transform === 0 : transform !== 0;
    const length = transformed ? s.base128() : origLength;
    entries.push({ tag, transform: transformed ? 1 : 0, origLength, length });
  }

  // The tables' declared lengths are exactly what the stream decompresses to: stop beyond that.
  const expected = entries.reduce((sum, e) => sum + e.length, 0);
  if (expected > MAX_SFNT_BYTES) throw new RangeError('WOFF2: font too large');
  const data = await decompress(bytes.subarray(s.pos, s.pos + compressedSize), 'brotli', expected);
  const raw = new Map<string, Uint8Array>();
  let o = 0;
  for (const e of entries) {
    if (o + e.length > data.length) throw new Error('WOFF2: table data out of bounds');
    raw.set(e.tag, data.subarray(o, o + e.length));
    o += e.length;
  }

  const tables = new Map<string, Uint8Array>();
  const isT = (tag: string) => entries.find((e) => e.tag === tag)?.transform === 1;
  for (const e of entries) if (!e.transform) tables.set(e.tag, raw.get(e.tag)!);

  let xMins: Int16Array | null = null;
  if (isT('glyf')) {
    const r = reconstructGlyf(raw.get('glyf')!);
    tables.set('glyf', r.glyf);
    tables.set('loca', r.loca);
    xMins = r.xMins;
  }
  if (isT('hmtx')) {
    if (!xMins) throw new Error('WOFF2: transformed hmtx needs transformed glyf');
    const hhea = tables.get('hhea');
    if (!hhea) throw new Error('WOFF2: no hhea');
    const numHMetrics = new Reader(hhea).u16(34);
    tables.set('hmtx', reconstructHmtx(raw.get('hmtx')!, numHMetrics, xMins));
  }
  return { flavor, tables };
}

// ---- glyf / loca ----

function withSign(flag: number, v: number) {
  return flag & 1 ? v : -v;
}

function reconstructGlyf(t: Uint8Array): { glyf: Uint8Array; loca: Uint8Array; xMins: Int16Array } {
  const h = new Stream(t);
  h.u16(); // reserved
  const optionFlags = h.u16();
  const numGlyphs = h.u16();
  const indexFormat = h.u16();
  const sizes = Array.from({ length: 7 }, () => h.u32());
  let at = h.pos;
  const streams = sizes.map((len) => {
    const st = new Stream(t, at, len);
    at += len;
    return st;
  });
  const [nContourS, nPointsS, flagS, glyphS, compositeS, bboxS, instrS] = streams;
  const overlap = optionFlags & 1 ? new Stream(t, at, (numGlyphs + 7) >> 3) : null;
  const overlapBits = overlap ? overlap.bytes((numGlyphs + 7) >> 3) : null;

  const bitmapLen = ((numGlyphs + 31) >> 5) << 2;
  const bboxBitmap = bboxS.bytes(bitmapLen);
  const hasBbox = (i: number) => (bboxBitmap[i >> 3] & (0x80 >> (i & 7))) !== 0;

  const out = new Writer();
  const offsets: number[] = [];
  const xMins = new Int16Array(numGlyphs);

  for (let i = 0; i < numGlyphs; i++) {
    offsets.push(out.pos);
    const nContours = nContourS.i16();
    if (nContours === 0) {
      if (hasBbox(i)) throw new Error('WOFF2: bbox for empty glyph');
      continue;
    }
    if (nContours === -1) {
      // Composite: components are copied verbatim; bbox is always explicit.
      if (!hasBbox(i)) throw new Error('WOFF2: composite without bbox');
      const bbox = [bboxS.i16(), bboxS.i16(), bboxS.i16(), bboxS.i16()];
      const start = compositeS.pos;
      let flags: number;
      let haveInstructions = false;
      do {
        flags = compositeS.u16();
        compositeS.u16(); // glyph index
        compositeS.pos += flags & 0x0001 ? 4 : 2;
        if (flags & 0x0008) compositeS.pos += 2;
        else if (flags & 0x0040) compositeS.pos += 4;
        else if (flags & 0x0080) compositeS.pos += 8;
        if (flags & 0x0100) haveInstructions = true;
      } while (flags & 0x0020);
      if (compositeS.pos > compositeS.end) throw new RangeError('WOFF2 stream overrun');
      const components = t.subarray(start, compositeS.pos);
      out.u16(0xffff);
      for (const v of bbox) out.u16(v & 0xffff);
      out.bytes(components);
      if (haveInstructions) {
        const n = glyphS.u255();
        out.u16(n);
        out.bytes(instrS.bytes(n));
      }
      xMins[i] = bbox[0];
      out.pad(4);
      continue;
    }

    // Simple glyph
    const endPts: number[] = [];
    let total = 0;
    for (let c = 0; c < nContours; c++) {
      total += nPointsS.u255();
      endPts.push(total - 1);
    }
    // Every point takes one flag byte: refuse counts the data can't back (before allocating).
    if (nContours < 0 || total > flagS.end - flagS.pos) throw new RangeError('WOFF2: more points than flags');
    const xs = new Int32Array(total);
    const ys = new Int32Array(total);
    const on = new Uint8Array(total);
    let x = 0;
    let y = 0;
    for (let p = 0; p < total; p++) {
      const fb = flagS.u8();
      const f = fb & 0x7f;
      on[p] = fb & 0x80 ? 0 : 1;
      let dx: number;
      let dy: number;
      if (f < 10) {
        dx = 0;
        dy = withSign(f, ((f & 14) << 7) + glyphS.u8());
      } else if (f < 20) {
        dx = withSign(f, (((f - 10) & 14) << 7) + glyphS.u8());
        dy = 0;
      } else if (f < 84) {
        const b0 = f - 20;
        const b1 = glyphS.u8();
        dx = withSign(f, 1 + (b0 & 0x30) + (b1 >> 4));
        dy = withSign(f >> 1, 1 + ((b0 & 0x0c) << 2) + (b1 & 0x0f));
      } else if (f < 120) {
        const b0 = f - 84;
        dx = withSign(f, 1 + (Math.floor(b0 / 12) << 8) + glyphS.u8());
        dy = withSign(f >> 1, 1 + (((b0 % 12) >> 2) << 8) + glyphS.u8());
      } else if (f < 124) {
        const a = glyphS.u8();
        const b = glyphS.u8();
        const c = glyphS.u8();
        dx = withSign(f, (a << 4) + (b >> 4));
        dy = withSign(f >> 1, ((b & 0x0f) << 8) + c);
      } else {
        const a = glyphS.u8();
        const b = glyphS.u8();
        const c = glyphS.u8();
        const d = glyphS.u8();
        dx = withSign(f, (a << 8) + b);
        dy = withSign(f >> 1, (c << 8) + d);
      }
      x += dx;
      y += dy;
      xs[p] = x;
      ys[p] = y;
    }
    const instrLen = glyphS.u255();
    const instructions = instrS.bytes(instrLen);

    let bbox: number[];
    if (hasBbox(i)) bbox = [bboxS.i16(), bboxS.i16(), bboxS.i16(), bboxS.i16()];
    else {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let p = 0; p < total; p++) {
        x0 = Math.min(x0, xs[p]);
        y0 = Math.min(y0, ys[p]);
        x1 = Math.max(x1, xs[p]);
        y1 = Math.max(y1, ys[p]);
      }
      bbox = total ? [x0, y0, x1, y1] : [0, 0, 0, 0];
    }
    xMins[i] = bbox[0];

    out.u16(nContours);
    for (const v of bbox) out.u16(v & 0xffff);
    for (const e of endPts) out.u16(e);
    out.u16(instrLen);
    out.bytes(instructions);

    // Standard TrueType point encoding (no flag repeats; simple and valid).
    const overlapFlag = overlapBits && overlapBits[i >> 3] & (0x80 >> (i & 7)) ? 0x40 : 0;
    const flagsOut = new Uint8Array(total);
    const xBytes = new Writer();
    const yBytes = new Writer();
    let px = 0;
    let py = 0;
    for (let p = 0; p < total; p++) {
      let fl = on[p] ? 0x01 : 0;
      if (p === 0) fl |= overlapFlag;
      const dx = xs[p] - px;
      const dy = ys[p] - py;
      px = xs[p];
      py = ys[p];
      if (dx === 0) fl |= 0x10;
      else if (dx > -256 && dx < 256) {
        fl |= 0x02 | (dx > 0 ? 0x10 : 0);
        xBytes.u8(Math.abs(dx));
      } else xBytes.u16(dx & 0xffff);
      if (dy === 0) fl |= 0x20;
      else if (dy > -256 && dy < 256) {
        fl |= 0x04 | (dy > 0 ? 0x20 : 0);
        yBytes.u8(Math.abs(dy));
      } else yBytes.u16(dy & 0xffff);
      flagsOut[p] = fl;
    }
    out.bytes(flagsOut);
    out.bytes(xBytes.done());
    out.bytes(yBytes.done());
    out.pad(4);
  }
  offsets.push(out.pos);

  const glyf = out.done();
  const loca = new Writer();
  for (const off of offsets) {
    if (indexFormat === 0) loca.u16(off >> 1);
    else loca.u32(off);
  }
  return { glyf, loca: loca.done(), xMins };
}

// ---- hmtx ----

function reconstructHmtx(t: Uint8Array, numHMetrics: number, xMins: Int16Array): Uint8Array {
  const s = new Stream(t);
  const flags = s.u8();
  const numGlyphs = xMins.length;
  const advances = Array.from({ length: numHMetrics }, () => s.u16());
  const lsbs = Array.from({ length: numHMetrics }, (_, i) => (flags & 1 ? xMins[i] : s.i16()));
  const extra = Array.from({ length: numGlyphs - numHMetrics }, (_, i) => (flags & 2 ? xMins[numHMetrics + i] : s.i16()));
  const w = new Writer();
  for (let i = 0; i < numHMetrics; i++) {
    w.u16(advances[i]);
    w.u16(lsbs[i] & 0xffff);
  }
  for (const l of extra) w.u16(l & 0xffff);
  return w.done();
}
