/** The sfnt container (TrueType/OpenType): a directory of tables. WOFF/WOFF2 are decoded in woff.ts. */
import { Reader, Writer } from './binary.ts';

export interface Sfnt {
  /** 0x00010000 (TrueType outlines) or 'OTTO' (CFF outlines). */
  flavor: number;
  tables: Map<string, Uint8Array>;
}

export function isSfnt(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const v = new Reader(bytes).u32(0);
  return v === 0x00010000 || v === 0x4f54544f /* OTTO */ || v === 0x74727565 /* true */;
}

export function parseSfnt(bytes: Uint8Array): Sfnt {
  const r = new Reader(bytes);
  const flavor = r.u32(0);
  const numTables = r.u16(4);
  const tables = new Map<string, Uint8Array>();
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    tables.set(r.tag(rec), r.slice(r.u32(rec + 8), r.u32(rec + 12)));
  }
  return { flavor, tables };
}

function checksum(b: Uint8Array): number {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let sum = 0;
  const full = b.length & ~3;
  for (let i = 0; i < full; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  if (full < b.length) {
    let last = 0;
    for (let i = full; i < full + 4; i++) last = (last << 8) | (i < b.length ? b[i] : 0);
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum;
}

export function buildSfnt(font: Sfnt): Uint8Array {
  const tags = [...font.tables.keys()].sort();
  const n = tags.length;
  let pow = 1;
  let log = 0;
  while (pow * 2 <= n) {
    pow *= 2;
    log++;
  }
  const w = new Writer();
  w.u32(font.flavor);
  w.u16(n);
  w.u16(pow * 16);
  w.u16(log);
  w.u16(n * 16 - pow * 16);

  const headerEnd = 12 + n * 16;
  let offset = headerEnd;
  const placed: { tag: string; data: Uint8Array; offset: number }[] = [];
  for (const tag of tags) {
    let data = font.tables.get(tag)!;
    if (tag === 'head') {
      data = data.slice();
      new DataView(data.buffer, data.byteOffset).setUint32(8, 0); // checkSumAdjustment, set below
    }
    placed.push({ tag, data, offset });
    offset += (data.length + 3) & ~3;
  }
  for (const p of placed) {
    w.tag(p.tag);
    w.u32(checksum(p.data));
    w.u32(p.offset);
    w.u32(p.data.length);
  }
  for (const p of placed) {
    w.bytes(p.data);
    w.pad(4);
  }
  const out = w.done();
  const head = placed.find((p) => p.tag === 'head');
  if (head) {
    const adj = (0xb1b0afba - checksum(out)) >>> 0;
    new DataView(out.buffer).setUint32(head.offset + 8, adj);
  }
  return out;
}
