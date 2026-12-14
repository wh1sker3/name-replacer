/** Big-endian binary reading/writing for OpenType structures. */

export class Reader {
  readonly view: DataView;
  readonly bytes: Uint8Array;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get length() {
    return this.bytes.byteLength;
  }

  u8(o: number) {
    return this.view.getUint8(o);
  }
  u16(o: number) {
    return this.view.getUint16(o);
  }
  i16(o: number) {
    return this.view.getInt16(o);
  }
  u32(o: number) {
    return this.view.getUint32(o);
  }
  tag(o: number) {
    return String.fromCharCode(this.u8(o), this.u8(o + 1), this.u8(o + 2), this.u8(o + 3));
  }
  slice(o: number, len: number) {
    if (o < 0 || o + len > this.length) throw new RangeError(`slice ${o}+${len} out of bounds (${this.length})`);
    return this.bytes.subarray(o, o + len);
  }
}

export class Writer {
  private buf = new Uint8Array(1024);
  private view = new DataView(this.buf.buffer);
  pos = 0;

  private ensure(n: number) {
    if (this.pos + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.pos + n) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.pos));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  u8(v: number) {
    this.ensure(1);
    this.view.setUint8(this.pos, v);
    this.pos += 1;
  }
  u16(v: number) {
    if (v < 0 || v > 0xffff || !Number.isInteger(v)) throw new RangeError(`u16 out of range: ${v}`);
    this.ensure(2);
    this.view.setUint16(this.pos, v);
    this.pos += 2;
  }
  u32(v: number) {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0);
    this.pos += 4;
  }
  tag(t: string) {
    for (let i = 0; i < 4; i++) this.u8(t.charCodeAt(i) || 0x20);
  }
  bytes(b: Uint8Array) {
    this.ensure(b.length);
    this.buf.set(b, this.pos);
    this.pos += b.length;
  }
  pad(align: number) {
    while (this.pos % align) this.u8(0);
  }

  /** Reserves a u16 and returns a setter for it. */
  reserve16(): (v: number) => void {
    const at = this.pos;
    this.u16(0);
    return (v) => {
      if (v < 0 || v > 0xffff) throw new RangeError(`offset16 overflow: ${v}`);
      this.view.setUint16(at, v);
    };
  }
  reserve32(): (v: number) => void {
    const at = this.pos;
    this.u32(0);
    return (v) => this.view.setUint32(at, v >>> 0);
  }

  done(): Uint8Array {
    return this.buf.slice(0, this.pos);
  }
}

/**
 * Hard ceiling for a decoded font (any font a site really serves is far smaller). Fonts come
 * from web pages, so their headers are untrusted: never decompress or allocate more than this.
 */
export const MAX_SFNT_BYTES = 64 * 1024 * 1024;

/**
 * Decompresses with the platform's DecompressionStream, but stops as soon as the output
 * would exceed `limit` (a compression bomb must not exhaust memory).
 */
export async function decompress(data: Uint8Array, format: string, limit: number): Promise<Uint8Array> {
  const max = Math.min(limit, MAX_SFNT_BYTES);
  const reader = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream(format as CompressionFormat))
    .getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new RangeError(`decompressed data exceeds ${max} bytes`);
    }
    chunks.push(value);
  }
  const out = new Uint8Array(size);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}
