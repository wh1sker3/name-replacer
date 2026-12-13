/** Character → glyph mapping (cmap formats 4 and 12, which is what web fonts use). */
import { Reader } from './binary.ts';

export function parseCmap(table: Uint8Array): Map<number, number> {
  const r = new Reader(table);
  const count = r.u16(2);
  // Prefer full-Unicode subtables (format 12), then BMP (format 4).
  const candidates: { score: number; offset: number }[] = [];
  for (let i = 0; i < count; i++) {
    const rec = 4 + i * 8;
    const platform = r.u16(rec);
    const encoding = r.u16(rec + 2);
    const offset = r.u32(rec + 4);
    const format = r.u16(offset);
    const unicode = platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!unicode) continue;
    if (format === 12) candidates.push({ score: 2, offset });
    else if (format === 4) candidates.push({ score: 1, offset });
  }
  candidates.sort((a, b) => b.score - a.score);
  const map = new Map<number, number>();
  for (const c of candidates) {
    if (r.u16(c.offset) === 12) readFormat12(r, c.offset, map);
    else readFormat4(r, c.offset, map);
    if (map.size) break;
  }
  return map;
}

function readFormat4(r: Reader, o: number, map: Map<number, number>) {
  const segX2 = r.u16(o + 6);
  const ends = o + 14;
  const starts = ends + segX2 + 2;
  const deltas = starts + segX2;
  const rangeOffsets = deltas + segX2;
  for (let s = 0; s < segX2; s += 2) {
    const end = r.u16(ends + s);
    const start = r.u16(starts + s);
    const delta = r.i16(deltas + s);
    const ro = r.u16(rangeOffsets + s);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let gid: number;
      if (ro === 0) gid = (c + delta) & 0xffff;
      else {
        const at = rangeOffsets + s + ro + (c - start) * 2;
        if (at + 2 > r.length) continue;
        gid = r.u16(at);
        if (gid !== 0) gid = (gid + delta) & 0xffff;
      }
      if (gid !== 0 && !map.has(c)) map.set(c, gid);
    }
  }
}

function readFormat12(r: Reader, o: number, map: Map<number, number>) {
  const groups = r.u32(o + 12);
  for (let i = 0; i < groups; i++) {
    const g = o + 16 + i * 12;
    const start = r.u32(g);
    const end = r.u32(g + 4);
    const gid = r.u32(g + 8);
    for (let c = start; c <= end; c++) if (gid + (c - start) !== 0) map.set(c, gid + (c - start));
  }
}
