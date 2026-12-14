/** Turns whatever a site serves (TTF/OTF, WOFF, WOFF2) into a plain sfnt. */
import { MAX_SFNT_BYTES, Reader, decompress } from './binary.ts';
import { buildSfnt, isSfnt, parseSfnt, type Sfnt } from './sfnt.ts';
import { parseWoff2 } from './woff2.ts';

async function parseWoff1(bytes: Uint8Array): Promise<Sfnt> {
  const r = new Reader(bytes);
  const flavor = r.u32(4);
  const numTables = r.u16(12);
  const tables = new Map<string, Uint8Array>();
  let total = 0;
  for (let i = 0; i < numTables; i++) {
    const e = 44 + i * 20;
    const tag = r.tag(e);
    const offset = r.u32(e + 4);
    const compLength = r.u32(e + 8);
    const origLength = r.u32(e + 12);
    const data = r.slice(offset, compLength);
    // origLength is the table's declared size: inflate no further than that.
    total += origLength;
    if (total > MAX_SFNT_BYTES) throw new RangeError('WOFF: font too large');
    tables.set(tag, compLength < origLength ? await decompress(data, 'deflate', origLength) : data);
  }
  return { flavor, tables };
}

export type FontFormat = 'sfnt' | 'woff' | 'woff2';

export function detectFormat(bytes: Uint8Array): FontFormat | null {
  if (bytes.length < 12) return null;
  const sig = new Reader(bytes).tag(0);
  if (sig === 'wOFF') return 'woff';
  if (sig === 'wOF2') return 'woff2';
  return isSfnt(bytes) ? 'sfnt' : null;
}

export async function toSfnt(bytes: Uint8Array): Promise<Sfnt> {
  switch (detectFormat(bytes)) {
    case 'sfnt':
      return parseSfnt(bytes);
    case 'woff':
      return parseWoff1(bytes);
    case 'woff2':
      return parseWoff2(bytes);
    default:
      throw new Error('not a font (or a font collection, which is not supported)');
  }
}

export { buildSfnt };
